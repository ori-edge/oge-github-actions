/**
 * shared/github-api.js — GitHub REST API helpers for semver tag operations.
 *
 * No @actions/core dependency — pass a log function where logging is needed.
 * This allows clean imports from tests in action subdirectories without
 * needing @actions/core in node_modules above the action directory.
 */

import { checkTagPrefix, parseVersion } from "./semver.js";

const TAG_PEEL_BATCH_SIZE = 10;
const MAX_TAG_PEEL_DEPTH = 16;
const MAX_PREFIXED_ANNOTATED_PEELS = 50;

class EmptyRepositoryError extends Error {}

async function peelAnnotatedTag(octokit, owner, repo, initialSha) {
  let type = "tag";
  let sha = initialSha;
  const seen = new Set();

  for (let depth = 0; depth < MAX_TAG_PEEL_DEPTH && type === "tag"; depth++) {
    if (!sha) {
      throw new Error("Malformed annotated tag object: missing target sha");
    }
    if (seen.has(sha)) return null;
    seen.add(sha);
    const { data } = await octokit.rest.git.getTag({ owner, repo, tag_sha: sha });
    type = data?.object?.type;
    sha = data?.object?.sha;
  }

  if (type === "commit" && sha) return sha;
  if (type === "blob" || type === "tree") return null;
  throw new Error(`Unable to peel annotated tag ${initialSha} to a commit (resolved type=${type})`);
}

async function fetchViaMatchingRefs(octokit, owner, repo, prefix, pattern, canListTags) {
  const ref = prefix === "" ? "tags" : `tags/${prefix}`;
  let data;
  try {
    ({ data } = await octokit.rest.git.listMatchingRefs({ owner, repo, ref }));
  } catch (err) {
    if (err?.status === 409) {
      throw new EmptyRepositoryError(err.message);
    }
    throw err;
  }
  if (!Array.isArray(data)) {
    throw new Error("Unexpected response from git.listMatchingRefs");
  }

  const semver = [];
  const annotated = [];
  for (const entry of data) {
    if (typeof entry?.ref !== "string" || !entry.ref.startsWith("refs/tags/")) continue;
    const name = entry.ref.slice("refs/tags/".length);
    if (!pattern.test(name)) continue;

    const obj = entry.object;
    if (!obj?.type || !obj.sha) {
      throw new Error(`Malformed tag ref ${entry.ref}: missing object metadata`);
    }
    if (obj.type === "commit") {
      semver.push({ name, sha: obj.sha });
    } else if (obj.type === "tag") {
      annotated.push({ name, sha: obj.sha });
    } else if (obj.type !== "blob" && obj.type !== "tree") {
      throw new Error(`Unexpected tag ref target type ${obj.type} for ${entry.ref}`);
    }
  }

  if (annotated.length > 0) {
    // Avoid N+1 getTag fan-out when peeling would cost more requests than repos.listTags.
    const peelLimit = prefix === ""
      ? Math.ceil(data.length / 100)
      : MAX_PREFIXED_ANNOTATED_PEELS;
    if (canListTags && annotated.length > peelLimit) {
      throw new Error(
        `Annotated tag peel count (${annotated.length}) exceeds listTags threshold (${peelLimit})`,
      );
    }
    if (typeof octokit.rest?.git?.getTag !== "function") {
      throw new Error("git.getTag is unavailable to dereference annotated tags");
    }
  }

  for (let i = 0; i < annotated.length; i += TAG_PEEL_BATCH_SIZE) {
    const batch = annotated.slice(i, i + TAG_PEEL_BATCH_SIZE);
    const peeled = await Promise.all(
      batch.map(async (item) => ({
        name: item.name,
        sha: await peelAnnotatedTag(octokit, owner, repo, item.sha),
      })),
    );
    for (const item of peeled) {
      if (item.sha) semver.push(item);
    }
  }

  return semver;
}

async function fetchViaListTags(octokit, owner, repo, pattern) {
  const tags = await octokit.paginate(octokit.rest.repos.listTags, {
    owner,
    repo,
    per_page: 100,
  });
  return tags
    .filter((t) => pattern.test(t.name))
    .map((t) => ({ name: t.name, sha: t.commit.sha }));
}

/**
 * fetchSemverTags returns all semver tags of the repository, oldest first.
 *
 * Without a prefix, it returns the tags vX.Y.Z and X.Y.Z. With a prefix, such
 * as "tools/", it returns only the tags <prefix>vX.Y.Z. The two sets do not
 * overlap, so a repository can version a subdirectory on its own.
 *
 * Uses git.listMatchingRefs to fetch all matching tag refs in a single REST
 * call (peeling annotated tags on demand via git.getTag when cheaper than
 * pagination), and falls back to paginated repos.listTags when listMatchingRefs
 * is unavailable, fails, or would require excessive tag peeling.
 */
export async function fetchSemverTags(octokit, owner, repo, prefix = "") {
  checkTagPrefix(prefix);
  const pattern = prefix === ""
    ? /^v?\d+\.\d+\.\d+$/
    : new RegExp(`^${escapeRegExp(prefix)}v\\d+\\.\\d+\\.\\d+$`);

  let semver;
  const canMatchRefs = typeof octokit.rest?.git?.listMatchingRefs === "function";
  const canListTags = typeof octokit.paginate === "function" && Boolean(octokit.rest?.repos?.listTags);

  if (canMatchRefs) {
    try {
      semver = await fetchViaMatchingRefs(octokit, owner, repo, prefix, pattern, canListTags);
    } catch (err) {
      if (err instanceof EmptyRepositoryError) {
        return [];
      }
      if (!canListTags) throw err;
      console.warn(`fetchSemverTags: listMatchingRefs failed (${err?.message || err}); falling back to repos.listTags`);
      semver = await fetchViaListTags(octokit, owner, repo, pattern);
    }
  } else {
    semver = await fetchViaListTags(octokit, owner, repo, pattern);
  }

  semver.sort((a, b) => {
    const av = parseVersion(a.name);
    const bv = parseVersion(b.name);
    // Deterministic tie-breaker puts vX.Y.Z before bare X.Y.Z (matching repos.listTags).
    return (
      av.major - bv.major ||
      av.minor - bv.minor ||
      av.patch - bv.patch ||
      (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)
    );
  });

  return semver;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function walkFirstParents(octokit, owner, repo, sha, depth) {
  let current = sha;
  for (let i = 0; i < depth; i++) {
    const { data } = await octokit.rest.git.getCommit({ owner, repo, commit_sha: current });
    if (!data.parents || data.parents.length === 0) {
      throw new Error(`Reached root commit after ${i} hops, cannot walk ${depth} parents from ${sha}`);
    }
    current = data.parents[0].sha;
  }
  return current;
}

export async function isAncestorOf(octokit, owner, repo, ancestorSha, headSha) {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${ancestorSha}...${headSha}`,
  });
  return data.status === "ahead" || data.status === "identical";
}

export async function resolveBase(octokit, owner, repo, tag, headSha, depth, log = () => {}) {
  const { baseSha, parentSha } = await baseOnBranch(octokit, owner, repo, tag, headSha, depth, log);
  if (baseSha) return baseSha;

  throw new Error(
    `Tag ${tag.name}: neither the tag commit (${tag.sha}) nor its depth-${depth} ` +
    `first-parent (${parentSha}) is an ancestor of HEAD (${headSha}). ` +
    `Check your tagging topology or adjust tag-parent-depth.`,
  );
}

/**
 * findBaseTag walks the semver tags from newest to oldest and returns the
 * first tag that is on the current branch, with its base commit.
 *
 * A newer tag can be off the branch: a release that main cut after a pull
 * request branched off it. The pull request then builds from the release that
 * it branched from, rather than failing until it merges main.
 *
 * semverTags must be sorted oldest first, as fetchSemverTags returns them.
 */
export async function findBaseTag(octokit, owner, repo, semverTags, headSha, depth, log = () => {}) {
  for (let i = semverTags.length - 1; i >= 0; i--) {
    const tag = semverTags[i];
    const { baseSha } = await baseOnBranch(octokit, owner, repo, tag, headSha, depth, log);
    if (baseSha) return { tag, baseSha };
    log(`Tag ${tag.name} is not on the current branch, trying an older tag`);
  }
  throw new Error(
    `No semver tag, nor its depth-${depth} first-parent, is an ancestor of HEAD (${headSha}). ` +
    `Check your tagging topology or adjust tag-parent-depth.`,
  );
}

/**
 * baseOnBranch finds the base commit of one tag: the tag commit, or its
 * depth-th first-parent, when that commit is an ancestor of HEAD. baseSha is
 * null when neither is. parentSha is the first-parent that it walked to.
 */
async function baseOnBranch(octokit, owner, repo, tag, headSha, depth, log) {
  if (await isAncestorOf(octokit, owner, repo, tag.sha, headSha)) {
    log(`Tag ${tag.name} commit ${tag.sha} is directly on the current branch`);
    return { baseSha: tag.sha, parentSha: null };
  }

  const parentSha = await walkFirstParents(octokit, owner, repo, tag.sha, depth);
  log(`Tag ${tag.name}: walked ${depth} parent(s) from ${tag.sha} → ${parentSha}`);

  if (await isAncestorOf(octokit, owner, repo, parentSha, headSha)) {
    log(`Base commit ${parentSha} is on the current branch ✓`);
    return { baseSha: parentSha, parentSha };
  }
  return { baseSha: null, parentSha };
}

export async function commitMessagesSince(octokit, owner, repo, baseSha, headSha, log = () => {}) {
  const comparison = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${baseSha}...${headSha}`,
    per_page: 250,
  });

  const { status, total_commits, commits } = comparison.data;

  if (status === "behind" || status === "identical") {
    return { messages: [], shas: [], count: 0 };
  }

  if (commits.length === total_commits) {
    return {
      messages: commits.map((c) => c.commit.message),
      shas: commits.map((c) => c.sha),
      count: total_commits,
    };
  }

  // The comparison has no URL for its commits. Page through the comparison
  // itself: with a page parameter, it returns every commit of the range.
  log(`Range has ${total_commits} commits (>250) — paginating`);
  const messages = [];
  const shas = [];
  for (let page = 1; messages.length < total_commits; page++) {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
      owner,
      repo,
      basehead: `${baseSha}...${headSha}`,
      per_page: 100,
      page,
    });
    if (data.commits.length === 0) break;
    for (const c of data.commits) {
      messages.push(c.commit.message);
      shas.push(c.sha);
    }
  }
  return { messages, shas, count: total_commits };
}

/**
 * parsePaths reads the paths input: one entry for each line or comma. An entry
 * that starts with "!" excludes a path.
 */
export function parsePaths(input) {
  return (input || "")
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

/**
 * touchesPaths reports whether a commit that changed the given files is in
 * scope of the path entries.
 *
 * An entry is a file or a directory, relative to the repository root. A
 * directory matches each file under it. An entry with a leading "!" excludes
 * its files. A file is in scope when it matches an include entry, or when no
 * include entry exists, and it matches no exclude entry. The commit is in scope
 * when one of its files is in scope. A commit with no files is out of scope.
 */
export function touchesPaths(files, paths) {
  const includes = paths.filter((p) => !p.startsWith("!"));
  const excludes = paths.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const under = (file, entry) => {
    const dir = entry.replace(/\/+$/, "");
    return file === dir || file.startsWith(`${dir}/`);
  };
  return files.some((f) =>
    (includes.length === 0 || includes.some((e) => under(f, e))) &&
    !excludes.some((e) => under(f, e)));
}

/**
 * filterCommitsByPaths returns the indexes of the commits whose files are in
 * scope of the path entries. It reads the files of each commit, so keep the
 * range short: one release reads the commits since the last tag.
 */
export async function filterCommitsByPaths(octokit, owner, repo, shas, paths, log = () => {}) {
  const kept = [];
  for (let i = 0; i < shas.length; i++) {
    const files = await commitFiles(octokit, owner, repo, shas[i]);
    if (touchesPaths(files, paths)) {
      kept.push(i);
    } else {
      log(`Commit ${shas[i]} touches no path in scope — skipped`);
    }
  }
  return kept;
}

async function commitFiles(octokit, owner, repo, sha) {
  const files = await octokit.paginate(
    octokit.rest.repos.getCommit,
    { owner, repo, ref: sha, per_page: 100 },
    (resp) => resp.data.files || [],
  );
  return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
}

export async function countAllCommits(octokit, owner, repo, headSha) {
  let count = 0;
  for await (const resp of octokit.paginate.iterator(
    octokit.rest.repos.listCommits,
    { owner, repo, sha: headSha, per_page: 100 },
  )) {
    count += resp.data.length;
  }
  return count;
}

export async function tagExists(octokit, owner, repo, tag) {
  try {
    await octokit.rest.git.getRef({ owner, repo, ref: `tags/${tag}` });
    return true;
  } catch (err) {
    if (err.status === 404) return false;
    throw err;
  }
}
