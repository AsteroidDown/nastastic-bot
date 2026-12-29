import { constants } from "node:fs";
import { open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ChannelType, type Client, escapeMarkdown, PermissionFlagsBits } from "discord.js";

function requestMessage(id: string, data: unknown) {
  if (!data || typeof data !== "object") throw new Error("Invalid alert");
  const { title, mediaId, selection, requester, service, createdAt } = data as Record<string, unknown>;
  if (typeof title !== "string" || !title || title.length > 256 ||
      typeof mediaId !== "string" || !/^(movie|show):[1-9]\d{0,9}$/.test(mediaId) ||
      typeof selection !== "string" || !selection || selection.length > 1024 ||
      typeof requester !== "string" || !requester || requester.length > 128 ||
      service !== (mediaId.startsWith("movie:") ? "Radarr" : "Sonarr") ||
      typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error("Invalid alert");
  }
  return {
    nonce: id.replaceAll("-", "").slice(0, 24),
    enforceNonce: true,
    allowedMentions: { parse: [] },
    embeds: [{
      author: { name: "NAStastic · New request" },
      title: escapeMarkdown(title).slice(0, 256),
      url: "https://nastastic.app/#title/" + mediaId,
      color: 0xffae0b,
      fields: [
        { name: "Requested by", value: escapeMarkdown(requester), inline: true },
        { name: "Service", value: String(service), inline: true },
        { name: "Selection", value: escapeMarkdown(selection).slice(0, 1024) }
      ],
      timestamp: new Date(createdAt).toISOString()
    }]
  };
}

export async function deliverRequests(dir: string, client: Client, guildId: string, channelId: string) {
  const files = (await readdir(dir)).filter(name =>
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/.test(name));
  if (!files.length) return;

  const channel = await client.channels.fetch(channelId, { force: true });
  if (channel?.type !== ChannelType.GuildText || channel.guildId !== guildId ||
      !channel.permissionOverwrites.cache.get(guildId)?.deny.has(PermissionFlagsBits.ViewChannel)) {
    throw new Error("Check private channel permissions");
  }

  for (const name of files) {
    const path = join(dir, name);
    let message;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 16384) throw new Error("Invalid file");
        message = requestMessage(name.slice(0, -5), JSON.parse(await file.readFile("utf8")));
      } finally {
        await file.close();
      }
    } catch {
      console.warn("Skipping unreadable or malformed request alert.");
      continue;
    }
    await channel.send(message);
    await unlink(path);
  }
}

export function startRequestAlerts(client: Client, guildId: string) {
  const channelId = process.env.REQUESTS_CHANNEL_ID?.trim();
  if (!channelId) return;
  const dir = process.env.REQUEST_ALERT_DIR || "/request-alerts";
  async function poll() {
    let delay = 5000;
    try {
      if (client.isReady()) await deliverRequests(dir, client, guildId, channelId!);
    } catch {
      console.warn("Request alerts pending. Check shared folder and private Discord channel access.");
      delay = 60000;
    }
    setTimeout(poll, delay).unref();
  }
  void poll();
}
