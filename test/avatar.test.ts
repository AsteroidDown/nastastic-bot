import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyAvatar } from "../src/discord/avatar.js";

test("avatar upload retries failures and skips the same logo after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "nastastic-avatar-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let attempts = 0;
  const user = { id: "123", async setAvatar(image: unknown) {
    assert.ok(Buffer.isBuffer(image));
    attempts++;
    if (attempts === 1) throw new Error("offline");
  }};
  await assert.rejects(applyAvatar(user, dir), /offline/);
  await applyAvatar(user, dir);
  await applyAvatar(user, dir);
  assert.equal(attempts, 2);
});
