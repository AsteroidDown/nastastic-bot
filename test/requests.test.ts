import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ChannelType, type Client, PermissionFlagsBits } from "discord.js";
import { deliverRequests } from "../src/discord/requests.js";

test("website alerts wait for a private channel and successful send", async t => {
  const dir = await mkdtemp(join(tmpdir(), "alerts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = randomUUID() + ".json";
  await writeFile(join(dir, file), JSON.stringify({
    title: "Movie", mediaId: "movie:123", requester: "@everyone", selection: "Movie",
    service: "Radarr", createdAt: new Date().toISOString()
  }));
  await writeFile(join(dir, "other.tmp"), "ignored");
  let privateChannel = false;
  let offline = true;
  const messages: any[] = [];
  const client = { channels: { fetch: async () => ({
    type: ChannelType.GuildText, guildId: "guild",
    permissionOverwrites: { cache: new Map([["guild", {
      deny: { has: (flag: bigint) => privateChannel && flag === PermissionFlagsBits.ViewChannel }
    }]]) },
    send: async (message: unknown) => {
      messages.push(message);
      if (offline) throw new Error("offline");
    }
  }) } } as unknown as Client;
  const deliver = (guild = "guild") => deliverRequests(dir, client, guild, "channel");
  await assert.rejects(deliver(), /private channel/);
  privateChannel = true;
  await assert.rejects(deliver("other"), /private channel/);
  assert.equal(messages.length, 0);
  await assert.rejects(deliver(), /offline/);
  assert.ok((await readdir(dir)).includes(file));
  offline = false;
  await deliver();
  await deliver();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].nonce, messages[1].nonce);
  assert.deepEqual(messages[1].allowedMentions.parse, []);
  assert.equal(messages[1].embeds[0].url, "https://nastastic.app/#title/movie:123");
  assert.deepEqual(await readdir(dir), ["other.tmp"]);
});

import { withSiteNote } from "../src/discord/messages.js";

test("final Discord results retain their message and link to the site within Discord's limit", () => {
  for (const result of ["Found!", "No matches.", "a".repeat(2000)]) {
    const reply = withSiteNote(result);
    assert.ok(reply.length <= 2000);
    assert.ok(reply.startsWith(result.slice(0, 10)));
    assert.equal(reply.match(/https:\/\/nastastic\.app/g)?.length, 1);
  }
});
