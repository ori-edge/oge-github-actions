/**
 * shared/test/index.test.js
 *
 * Canonical tests for all shared functions.
 * Tests for semver.js and github-api.js live here — do not duplicate
 * them in individual action test files.
 *
 * Run with: node --test test/index.test.js  (Node 18+)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  Bump, bumpFromCommit, bumpName, parseVersion, applyBump, versionString, sanitizeBranchName,
  checkTagPrefix,
} from "../semver.js";
import {
  walkFirstParents, isAncestorOf, resolveBase, findBaseTag, commitMessagesSince, tagExists,
  fetchSemverTags, parsePaths, touchesPaths, filterCommitsByPaths,
} from "../github-api.js";

// ── Stub octokit ──────────────────────────────────────────────────────────────

function makeOctokit({ parents = {}, statuses = {}, refs = {} } = {}) {
  return {
    rest: {
      git: {
        getCommit: async ({ commit_sha }) => {
          const ps = parents[commit_sha];
          if (ps === undefined) throw Object.assign(new Error("Not Found"), { status: 404 });
          if (ps.length === 0) throw new Error(`Reached root commit at ${commit_sha}`);
          return { data: { parents: ps.map((sha) => ({ sha })) } };
        },
        getRef: async ({ ref }) => {
          const tag = ref.replace(/^tags\//, "");
          if (!refs[tag]) throw Object.assign(new Error("Not Found"), { status: 404 });
          return { data: { object: { sha: refs[tag], type: "commit" } } };
        },
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          const base = basehead.split("...")[0];
          const status = statuses[base];
          if (status === undefined) throw new Error(`No status stub for base SHA: ${base}`);
          return { data: { status, total_commits: 2, commits: [
            { sha: "c1", commit: { message: "fix: a" } },
            { sha: "c2", commit: { message: "feat: b" } },
          ] } };
        },
      },
    },
  };
}

// ── semver.js: Bump ───────────────────────────────────────────────────────────

describe("Bump", () => {
  it("is ordered NONE < PATCH < MINOR < MAJOR", () => {
    assert.ok(Bump.NONE < Bump.PATCH);
    assert.ok(Bump.PATCH < Bump.MINOR);
    assert.ok(Bump.MINOR < Bump.MAJOR);
  });

  it("is frozen", () => {
    assert.throws(() => { Bump.NONE = 99; }, TypeError);
  });
});

// ── semver.js: bumpFromCommit ─────────────────────────────────────────────────

describe("bumpFromCommit", () => {
  it("classifies feat as minor", () => {
    assert.equal(bumpFromCommit("feat: add login"), Bump.MINOR);
    assert.equal(bumpFromCommit("feat(auth): support oauth"), Bump.MINOR);
  });

  it("classifies common patch types", () => {
    for (const type of ["fix", "chore", "ci", "docs", "style", "test", "build", "perf", "revert"]) {
      assert.equal(bumpFromCommit(`${type}: something`), Bump.PATCH, `type=${type}`);
    }
  });

  it("classifies type! subject as major", () => {
    assert.equal(bumpFromCommit("feat!: remove legacy api"), Bump.MAJOR);
    assert.equal(bumpFromCommit("chore(deps)!: upgrade node"), Bump.MAJOR);
  });

  it("classifies BREAKING CHANGE footer as major", () => {
    assert.equal(bumpFromCommit("feat: new auth\n\nBREAKING CHANGE: removed token"), Bump.MAJOR);
  });

  it("classifies BREAKING-CHANGE footer as major", () => {
    assert.equal(bumpFromCommit("fix: cfg\n\nBREAKING-CHANGE: key renamed"), Bump.MAJOR);
  });

  it("requires uppercase BREAKING CHANGE per spec", () => {
    assert.equal(bumpFromCommit("chore: tidy\n\nbreaking change: something"), Bump.PATCH);
  });

  it("ignores conventional type prefixes in body", () => {
    assert.equal(bumpFromCommit("chore: update\n\nfeat: note"), Bump.PATCH);
  });

  it("falls back to patch for non-conventional subjects", () => {
    assert.equal(bumpFromCommit("WIP"), Bump.PATCH);
    assert.equal(bumpFromCommit("Merge branch 'main'"), Bump.PATCH);
  });
});

// ── semver.js: bumpName ───────────────────────────────────────────────────────

describe("bumpName", () => {
  it("returns lowercase name for each level", () => {
    assert.equal(bumpName(Bump.NONE), "none");
    assert.equal(bumpName(Bump.PATCH), "patch");
    assert.equal(bumpName(Bump.MINOR), "minor");
    assert.equal(bumpName(Bump.MAJOR), "major");
  });
});

// ── semver.js: parseVersion ───────────────────────────────────────────────────

describe("parseVersion", () => {
  it("parses with v prefix", () => {
    assert.deepEqual(parseVersion("v1.2.3"), { major: 1, minor: 2, patch: 3 });
  });
  it("parses without v prefix", () => {
    assert.deepEqual(parseVersion("0.0.42"), { major: 0, minor: 0, patch: 42 });
  });
  it("parses with a tag prefix", () => {
    assert.deepEqual(parseVersion("tools/v0.3.1"), { major: 0, minor: 3, patch: 1 });
  });
  it("parses with a nested tag prefix", () => {
    assert.deepEqual(parseVersion("a/b/v2.0.7"), { major: 2, minor: 0, patch: 7 });
  });
});

// ── semver.js: applyBump ──────────────────────────────────────────────────────

describe("checkTagPrefix", () => {
  it("accepts an empty prefix and a prefix that ends in /", () => {
    checkTagPrefix("");
    checkTagPrefix("tools/");
    checkTagPrefix("a/b/");
  });

  it("rejects a prefix that does not end in /", () => {
    assert.throws(() => checkTagPrefix("tools"), /tag-prefix must end in "\/", got "tools"/);
    assert.throws(() => checkTagPrefix("tools-"), /got "tools-"/);
  });
});

describe("applyBump", () => {
  const base = { major: 1, minor: 2, patch: 3 };

  it("patch increments patch", () => {
    assert.deepEqual(applyBump(base, Bump.PATCH), { major: 1, minor: 2, patch: 4 });
  });
  it("minor increments minor and resets patch", () => {
    assert.deepEqual(applyBump(base, Bump.MINOR), { major: 1, minor: 3, patch: 0 });
  });
  it("major increments major and resets minor + patch", () => {
    assert.deepEqual(applyBump(base, Bump.MAJOR), { major: 2, minor: 0, patch: 0 });
  });

  describe("before 1.0.0", () => {
    it("major increments minor and resets patch", () => {
      assert.deepEqual(applyBump({ major: 0, minor: 4, patch: 7 }, Bump.MAJOR), { major: 0, minor: 5, patch: 0 });
    });
    it("major on 0.0.x increments minor", () => {
      assert.deepEqual(applyBump({ major: 0, minor: 0, patch: 3 }, Bump.MAJOR), { major: 0, minor: 1, patch: 0 });
    });
    it("minor increments minor", () => {
      assert.deepEqual(applyBump({ major: 0, minor: 4, patch: 7 }, Bump.MINOR), { major: 0, minor: 5, patch: 0 });
    });
    it("patch increments patch", () => {
      assert.deepEqual(applyBump({ major: 0, minor: 4, patch: 7 }, Bump.PATCH), { major: 0, minor: 4, patch: 8 });
    });
  });
});

// ── semver.js: versionString ──────────────────────────────────────────────────

describe("versionString", () => {
  it("formats as major.minor.patch", () => {
    assert.equal(versionString({ major: 2, minor: 0, patch: 0 }), "2.0.0");
    assert.equal(versionString({ major: 0, minor: 0, patch: 1 }), "0.0.1");
  });
});

// ── semver.js: sanitizeBranchName ─────────────────────────────────────────────

describe("sanitizeBranchName", () => {
  it("passes through simple alphanumeric-hyphen names", () => {
    assert.equal(sanitizeBranchName("main"), "main");
    assert.equal(sanitizeBranchName("oge-12318"), "oge-12318");
  });

  it("replaces slashes with hyphens", () => {
    assert.equal(sanitizeBranchName("feature/my-feature"), "feature-my-feature");
  });

  it("collapses multiple separators", () => {
    assert.equal(sanitizeBranchName("my..branch"), "my-branch");
    assert.equal(sanitizeBranchName("my//branch"), "my-branch");
  });

  it("trims leading and trailing hyphens", () => {
    assert.equal(sanitizeBranchName("/leading"), "leading");
    assert.equal(sanitizeBranchName("trailing/"), "trailing");
  });
});

// ── github-api.js: walkFirstParents ──────────────────────────────────────────

describe("walkFirstParents", () => {
  const O = "o", R = "r";

  it("returns the same SHA when depth is 0", async () => {
    const octokit = makeOctokit();
    assert.equal(await walkFirstParents(octokit, O, R, "sha-a", 0), "sha-a");
  });

  it("walks one parent", async () => {
    const octokit = makeOctokit({ parents: { "sha-a": ["sha-b"] } });
    assert.equal(await walkFirstParents(octokit, O, R, "sha-a", 1), "sha-b");
  });

  it("walks two parents", async () => {
    const octokit = makeOctokit({
      parents: { "sha-a": ["sha-b"], "sha-b": ["sha-c"] },
    });
    assert.equal(await walkFirstParents(octokit, O, R, "sha-a", 2), "sha-c");
  });

  it("throws when reaching root before depth is exhausted", async () => {
    const octokit = makeOctokit({ parents: { "sha-root": [] } });
    await assert.rejects(
      () => walkFirstParents(octokit, O, R, "sha-root", 1),
      /root commit/,
    );
  });
});

// ── github-api.js: isAncestorOf ───────────────────────────────────────────────

describe("isAncestorOf", () => {
  const O = "o", R = "r", HEAD = "head";

  it("returns true when status is ahead", async () => {
    const octokit = makeOctokit({ statuses: { "ancestor": "ahead" } });
    assert.equal(await isAncestorOf(octokit, O, R, "ancestor", HEAD), true);
  });

  it("returns true when status is identical", async () => {
    const octokit = makeOctokit({ statuses: { "ancestor": "identical" } });
    assert.equal(await isAncestorOf(octokit, O, R, "ancestor", HEAD), true);
  });

  it("returns false when status is behind", async () => {
    const octokit = makeOctokit({ statuses: { "candidate": "behind" } });
    assert.equal(await isAncestorOf(octokit, O, R, "candidate", HEAD), false);
  });

  it("returns false when status is diverged", async () => {
    const octokit = makeOctokit({ statuses: { "candidate": "diverged" } });
    assert.equal(await isAncestorOf(octokit, O, R, "candidate", HEAD), false);
  });
});

// ── github-api.js: resolveBase ────────────────────────────────────────────────

describe("resolveBase", () => {
  const O = "owner", R = "repo", HEAD = "head-sha";

  it("case 1: returns tag.sha when tag commit is directly on the branch", async () => {
    const octokit = makeOctokit({ statuses: { "tag-sha": "ahead" } });
    const tag = { name: "v1.0.0", sha: "tag-sha" };
    assert.equal(await resolveBase(octokit, O, R, tag, HEAD, 1), "tag-sha");
  });

  it("case 1: accepts identical status (HEAD === tag commit)", async () => {
    const octokit = makeOctokit({ statuses: { "tag-sha": "identical" } });
    const tag = { name: "v1.0.0", sha: "tag-sha" };
    assert.equal(await resolveBase(octokit, O, R, tag, HEAD, 1), "tag-sha");
  });

  it("case 2: returns parent SHA for fishbone topology", async () => {
    const octokit = makeOctokit({
      parents: { "tag-sha": ["parent-sha"] },
      statuses: { "tag-sha": "diverged", "parent-sha": "ahead" },
    });
    const tag = { name: "v1.0.0", sha: "tag-sha" };
    assert.equal(await resolveBase(octokit, O, R, tag, HEAD, 1), "parent-sha");
  });

  it("case 2: walks depth=2 correctly", async () => {
    const octokit = makeOctokit({
      parents: { "tag-sha": ["parent-sha"], "parent-sha": ["grandparent-sha"] },
      statuses: { "tag-sha": "diverged", "grandparent-sha": "ahead" },
    });
    const tag = { name: "v1.0.0", sha: "tag-sha" };
    assert.equal(await resolveBase(octokit, O, R, tag, HEAD, 2), "grandparent-sha");
  });

  it("case 3: throws when neither tag nor parent is on the branch", async () => {
    const octokit = makeOctokit({
      parents: { "tag-sha": ["parent-sha"] },
      statuses: { "tag-sha": "diverged", "parent-sha": "behind" },
    });
    const tag = { name: "v1.0.0", sha: "tag-sha" };
    await assert.rejects(
      () => resolveBase(octokit, O, R, tag, HEAD, 1),
      (err) => {
        assert.ok(err.message.includes("v1.0.0"));
        assert.ok(err.message.includes("tag-sha"));
        assert.ok(err.message.includes("parent-sha"));
        return true;
      },
    );
  });

  it("case 3: throws on diverged at both levels", async () => {
    const octokit = makeOctokit({
      parents: { "tag-sha": ["parent-sha"] },
      statuses: { "tag-sha": "behind", "parent-sha": "diverged" },
    });
    const tag = { name: "v2.3.4", sha: "tag-sha" };
    await assert.rejects(() => resolveBase(octokit, O, R, tag, HEAD, 1), /v2\.3\.4/);
  });
});

// ── github-api.js: findBaseTag ────────────────────────────────────────────────

describe("findBaseTag", () => {
  const O = "owner", R = "repo", HEAD = "head-sha";

  it("returns the newest tag when it is on the branch", async () => {
    const octokit = makeOctokit({ statuses: { "old-sha": "ahead", "new-sha": "ahead" } });
    const tags = [{ name: "v0.2.0", sha: "old-sha" }, { name: "v0.3.0", sha: "new-sha" }];
    const found = await findBaseTag(octokit, O, R, tags, HEAD, 0);
    assert.equal(found.tag.name, "v0.3.0");
    assert.equal(found.baseSha, "new-sha");
  });

  it("skips a newer tag that main cut after the branch forked", async () => {
    const octokit = makeOctokit({ statuses: { "old-sha": "ahead", "new-sha": "diverged" } });
    const tags = [
      { name: "v0.2.0", sha: "old-sha" },
      { name: "0.3.0", sha: "new-sha" },
      { name: "v0.3.0", sha: "new-sha" },
    ];
    const logs = [];
    const found = await findBaseTag(octokit, O, R, tags, HEAD, 0, (m) => logs.push(m));
    assert.equal(found.tag.name, "v0.2.0");
    assert.equal(found.baseSha, "old-sha");
    assert.ok(logs.some((m) => m.includes("v0.3.0 is not on the current branch")));
  });

  it("uses the first-parent of an older fishbone tag", async () => {
    const octokit = makeOctokit({
      parents: { "new-sha": ["new-parent"], "old-sha": ["old-parent"] },
      statuses: {
        "new-sha": "diverged", "new-parent": "diverged",
        "old-sha": "diverged", "old-parent": "ahead",
      },
    });
    const tags = [{ name: "v1.0.0", sha: "old-sha" }, { name: "v1.1.0", sha: "new-sha" }];
    const found = await findBaseTag(octokit, O, R, tags, HEAD, 1);
    assert.equal(found.tag.name, "v1.0.0");
    assert.equal(found.baseSha, "old-parent");
  });

  it("throws when no tag is on the branch", async () => {
    const octokit = makeOctokit({ statuses: { "a-sha": "diverged", "b-sha": "behind" } });
    const tags = [{ name: "v1.0.0", sha: "a-sha" }, { name: "v1.1.0", sha: "b-sha" }];
    await assert.rejects(() => findBaseTag(octokit, O, R, tags, HEAD, 0), /No semver tag/);
  });
});

// ── github-api.js: commitMessagesSince ───────────────────────────────────────

describe("commitMessagesSince", () => {
  const O = "o", R = "r";

  it("returns messages when range is ahead", async () => {
    const octokit = makeOctokit({ statuses: { "base-sha": "ahead" } });
    const { messages, shas, count } = await commitMessagesSince(octokit, O, R, "base-sha", "head-sha");
    assert.equal(messages.length, 2);
    assert.deepEqual(shas, ["c1", "c2"]);
    assert.equal(count, 2);
  });

  it("returns empty when range is identical", async () => {
    const octokit = makeOctokit({ statuses: { "base-sha": "identical" } });
    const { messages } = await commitMessagesSince(octokit, O, R, "base-sha", "head-sha");
    assert.equal(messages.length, 0);
  });

  it("returns empty when range is behind", async () => {
    const octokit = makeOctokit({ statuses: { "base-sha": "behind" } });
    const { messages } = await commitMessagesSince(octokit, O, R, "base-sha", "head-sha");
    assert.equal(messages.length, 0);
  });

  it("pages through a range of more than 250 commits", async () => {
    const total = 520;
    const all = Array.from({ length: total }, (_, i) => ({ sha: `s${i}`, commit: { message: `fix: ${i}` } }));
    const calls = [];
    const octokit = {
      rest: {
        repos: {
          // Like GitHub: without a page parameter, the comparison holds 250
          // commits and no URL for the rest.
          compareCommitsWithBasehead: async (params) => {
            calls.push(params);
            const commits = params.page === undefined
              ? all.slice(0, 250)
              : all.slice((params.page - 1) * params.per_page, params.page * params.per_page);
            return { data: { status: "ahead", total_commits: total, commits } };
          },
        },
      },
    };
    const { messages, shas, count } = await commitMessagesSince(octokit, O, R, "base-sha", "head-sha");
    assert.equal(count, total);
    assert.deepEqual(messages, all.map((c) => c.commit.message));
    assert.deepEqual(shas, all.map((c) => c.sha));
    assert.deepEqual(calls.slice(1).map((c) => c.page), [1, 2, 3, 4, 5, 6]);
    assert.ok(calls.every((c) => c.basehead === "base-sha...head-sha"));
  });
});

// ── github-api.js: tagExists ──────────────────────────────────────────────────

describe("tagExists", () => {
  const O = "o", R = "r";

  it("returns true when ref exists", async () => {
    const octokit = makeOctokit({ refs: { "v1.2.3": "abc123" } });
    assert.equal(await tagExists(octokit, O, R, "v1.2.3"), true);
  });

  it("returns false when ref does not exist", async () => {
    const octokit = makeOctokit();
    assert.equal(await tagExists(octokit, O, R, "v1.2.3"), false);
  });
});

// ── github-api.js: fetchSemverTags ────────────────────────────────────────────

describe("fetchSemverTags", () => {
  const O = "o", R = "r";
  const names = ["v1.2.0", "1.2.0", "v1.10.0", "tools/v0.1.0", "tools/v0.10.0", "tools/v0.2.0",
    "tools/0.3.0", "other/v9.9.9", "v2.0.0-rc.1", "latest"];
  const octokit = {
    rest: { repos: { listTags: "listTags" } },
    paginate: async () => names.map((name) => ({ name, commit: { sha: `sha-${name}` } })),
  };

  it("without a prefix, reads vX.Y.Z and X.Y.Z, oldest first", async () => {
    const tags = await fetchSemverTags(octokit, O, R);
    assert.deepEqual(tags.map((t) => t.name), ["v1.2.0", "1.2.0", "v1.10.0"]);
  });

  it("with a prefix, reads only <prefix>vX.Y.Z, oldest first", async () => {
    const tags = await fetchSemverTags(octokit, O, R, "tools/");
    assert.deepEqual(tags.map((t) => t.name), ["tools/v0.1.0", "tools/v0.2.0", "tools/v0.10.0"]);
    assert.equal(tags[0].sha, "sha-tools/v0.1.0");
  });

  it("escapes the prefix", async () => {
    const tags = await fetchSemverTags(octokit, O, R, "tool./");
    assert.deepEqual(tags, []);
  });

  it("rejects a prefix that does not end in /", async () => {
    await assert.rejects(fetchSemverTags(octokit, O, R, "tools-"), /tag-prefix must end in "\/"/);
  });

  it("uses git.listMatchingRefs, peels multi-layer annotated tags, breaks dual-tag ties, and keeps full history", async () => {
    const calls = [];
    const tagObjects = {
      "tag-1": { type: "commit", sha: "sha-1.2.0" },
      "tag-layer-1": { type: "tag", sha: "tag-layer-2" },
      "tag-layer-2": { type: "tag", sha: "tag-layer-3" },
      "tag-layer-3": { type: "commit", sha: "sha-2.0.0" },
      "tag-blob": { type: "blob", sha: "blob-sha" },
    };
    const matchOctokit = {
      rest: {
        git: {
          listMatchingRefs: async ({ ref }) => {
            calls.push(ref);
            if (ref === "tags/tools/") {
              return {
                data: [
                  { ref: "refs/tags/tools/v0.10.0", object: { type: "tag", sha: "tag-1" } },
                  { ref: "refs/tags/tools/v0.2.0", object: { type: "commit", sha: "sha-0.2.0" } },
                  { ref: "refs/tags/tools/0.3.0", object: { type: "commit", sha: "sha-ignored" } },
                  { ref: "refs/tags/tools/v0.1.0", object: { type: "tag", sha: "tag-blob" } },
                ],
              };
            }
            // Simulate 100 maintenance 1.x tags plus an older v2.0.0 (3-layer annotated)
            // and dual-tagged 1.2.0 arriving before v1.2.0.
            const refs = [
              { ref: "refs/tags/1.2.0", object: { type: "commit", sha: "sha-1.2.0" } },
              { ref: "refs/tags/v1.2.0", object: { type: "tag", sha: "tag-1" } },
              { ref: "refs/tags/v2.0.0", object: { type: "tag", sha: "tag-layer-1" } },
              { ref: "refs/tags/legacy/v9.9.9", object: { type: "commit", sha: "sha-legacy" } },
            ];
            for (let i = 1; i <= 100; i++) {
              refs.push({ ref: `refs/tags/v1.0.${i}`, object: { type: "commit", sha: `sha-1.0.${i}` } });
            }
            return { data: refs };
          },
          getTag: async ({ tag_sha }) => ({ data: { object: tagObjects[tag_sha] } }),
        },
      },
    };

    const prefixed = await fetchSemverTags(matchOctokit, O, R, "tools/");
    assert.deepEqual(calls, ["tags/tools/"]);
    assert.deepEqual(prefixed, [
      { name: "tools/v0.2.0", sha: "sha-0.2.0" },
      { name: "tools/v0.10.0", sha: "sha-1.2.0" },
    ]);

    calls.length = 0;
    const all = await fetchSemverTags(matchOctokit, O, R);
    assert.deepEqual(calls, ["tags"]);
    assert.equal(all.length, 103);
    // v1.2.0 sorts before bare 1.2.0 regardless of API return order.
    const idxV = all.findIndex((t) => t.name === "v1.2.0");
    const idxBare = all.findIndex((t) => t.name === "1.2.0");
    assert.equal(idxV + 1, idxBare);
    // Highest semver is v2.0.0 peeled through 3 annotated tag layers.
    assert.deepEqual(all[all.length - 1], { name: "v2.0.0", sha: "sha-2.0.0" });
  });

  it("falls back to repos.listTags on listMatchingRefs error or malformed response, and handles empty 409 repo", async () => {
    const emptyOctokit = {
      rest: {
        git: {
          listMatchingRefs: async () => {
            const err = new Error("Git Repository is empty.");
            err.status = 409;
            throw err;
          },
        },
        repos: { listTags: "listTags" },
      },
      paginate: async () => {
        throw new Error("should not call listTags on 409 empty repo");
      },
    };
    assert.deepEqual(await fetchSemverTags(emptyOctokit, O, R), []);

    const fallbackOctokit = {
      rest: {
        git: {
          listMatchingRefs: async () => ({ data: null }),
        },
        repos: { listTags: "listTags" },
      },
      paginate: async () => [
        { name: "1.0.0", commit: { sha: "sha-1" } },
        { name: "v1.0.0", commit: { sha: "sha-1" } },
      ],
    };
    assert.deepEqual(await fetchSemverTags(fallbackOctokit, O, R), [
      { name: "v1.0.0", sha: "sha-1" },
      { name: "1.0.0", sha: "sha-1" },
    ]);

    // Falls back to repos.listTags when peeling annotated tags would cost more requests.
    let getTagCalled = false;
    const annotatedHeavyOctokit = {
      rest: {
        git: {
          listMatchingRefs: async () => ({
            data: [
              { ref: "refs/tags/v1.0.0", object: { type: "tag", sha: "t1" } },
              { ref: "refs/tags/v1.0.1", object: { type: "tag", sha: "t2" } },
            ],
          }),
          getTag: async () => {
            getTagCalled = true;
            throw new Error("should not call getTag when above threshold");
          },
        },
        repos: { listTags: "listTags" },
      },
      paginate: async () => [
        { name: "v1.0.1", commit: { sha: "sha-1.0.1" } },
        { name: "v1.0.0", commit: { sha: "sha-1.0.0" } },
      ],
    };
    assert.deepEqual(await fetchSemverTags(annotatedHeavyOctokit, O, R), [
      { name: "v1.0.0", sha: "sha-1.0.0" },
      { name: "v1.0.1", sha: "sha-1.0.1" },
    ]);
    assert.equal(getTagCalled, false);

    // Falls back to repos.listTags on malformed ref object or 409 during getTag peeling.
    const malformedRefOctokit = {
      rest: {
        git: {
          listMatchingRefs: async () => ({
            data: [{ ref: "refs/tags/v2.0.0", object: null }],
          }),
        },
        repos: { listTags: "listTags" },
      },
      paginate: async () => [{ name: "v2.0.0", commit: { sha: "sha-2.0.0" } }],
    };
    assert.deepEqual(await fetchSemverTags(malformedRefOctokit, O, R), [
      { name: "v2.0.0", sha: "sha-2.0.0" },
    ]);

    const peel409Octokit = {
      rest: {
        git: {
          listMatchingRefs: async () => ({
            data: [{ ref: "refs/tags/v2.0.0", object: { type: "tag", sha: "t2" } }],
          }),
          getTag: async () => {
            const err = new Error("Conflict");
            err.status = 409;
            throw err;
          },
        },
        repos: { listTags: "listTags" },
      },
      paginate: async () => [{ name: "v2.0.0", commit: { sha: "sha-2.0.0" } }],
    };
    assert.deepEqual(await fetchSemverTags(peel409Octokit, O, R), [
      { name: "v2.0.0", sha: "sha-2.0.0" },
    ]);
  });
});

// ── github-api.js: parsePaths, touchesPaths ───────────────────────────────────

describe("parsePaths", () => {
  it("splits on lines and commas and drops blanks", () => {
    assert.deepEqual(parsePaths("tools/\n !docs/ , \n\nREADME.md"), ["tools/", "!docs/", "README.md"]);
  });
  it("returns nothing for empty input", () => {
    assert.deepEqual(parsePaths(""), []);
    assert.deepEqual(parsePaths(undefined), []);
  });
});

describe("touchesPaths", () => {
  it("includes a file under a directory entry", () => {
    assert.equal(touchesPaths(["tools/cmd/x/main.go"], ["tools/"]), true);
    assert.equal(touchesPaths(["tools/cmd/x/main.go"], ["tools"]), true);
  });
  it("does not match a sibling with the same start", () => {
    assert.equal(touchesPaths(["toolsx/a.go"], ["tools/"]), false);
  });
  it("matches an exact file", () => {
    assert.equal(touchesPaths([".github/workflows/tools.yml"], [".github/workflows/tools.yml"]), true);
  });
  it("with only excludes, keeps a commit that touches a file outside them", () => {
    assert.equal(touchesPaths(["tools/a.go", "internal/b.go"], ["!tools/"]), true);
  });
  it("with only excludes, drops a commit that touches only excluded files", () => {
    assert.equal(touchesPaths(["tools/a.go", "tools/b.go"], ["!tools/"]), false);
  });
  it("an exclude wins over an include", () => {
    assert.equal(touchesPaths(["tools/testdata/x"], ["tools/", "!tools/testdata/"]), false);
    assert.equal(touchesPaths(["tools/testdata/x", "tools/a.go"], ["tools/", "!tools/testdata/"]), true);
  });
  it("a commit with no files is out of scope", () => {
    assert.equal(touchesPaths([], ["!tools/"]), false);
  });
});

describe("filterCommitsByPaths", () => {
  const O = "o", R = "r";
  const files = {
    a: [{ filename: "tools/a.go" }],
    b: [{ filename: "internal/b.go" }],
    c: [{ filename: "internal/c.go", previous_filename: "tools/c.go" }],
  };
  const octokit = {
    rest: { repos: { getCommit: "getCommit" } },
    paginate: async (_fn, { ref }, map) => map({ data: { files: files[ref] } }),
  };

  it("keeps the indexes of the commits in scope", async () => {
    assert.deepEqual(await filterCommitsByPaths(octokit, O, R, ["a", "b", "c"], ["tools/"]), [0, 2]);
    assert.deepEqual(await filterCommitsByPaths(octokit, O, R, ["a", "b", "c"], ["!tools/"]), [1, 2]);
  });
});
