import { applyAvatar } from "./discord/avatar.js";
import { startRequestAlerts } from "./discord/requests.js";
import { Events } from "discord.js";
import { RadarrClient } from "./arr/radarr.js";
import { SonarrClient } from "./arr/sonarr.js";
import { loadConfig } from "./config.js";
import { createDiscordClient } from "./discord/messages.js";
import { createReleaseAnnouncer } from "./discord/releases.js";
import { startArrWebhookServer } from "./webhooks/arr.js";

async function main(): Promise<void> {
  const config = loadConfig();

  const radarr = new RadarrClient(
    config.radarr.url,
    config.radarr.apiKey,
    config.radarr.rootFolder,
    config.radarr.minimumAvailability,
    config.search.timeoutMs,
    config.search.pollIntervalMs
  );

  const sonarr = new SonarrClient(
    config.sonarr.url,
    config.sonarr.apiKey,
    config.sonarr.rootFolder,
    config.sonarr.seriesType,
    config.search.timeoutMs,
    config.search.pollIntervalMs
  );

  const client = createDiscordClient({ config, radarr, sonarr });
  await client.login(config.discord.token);
  if (!client.isReady()) {
    await new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
  }
  console.log(`NAStastic Bot running commit ${process.env.APP_COMMIT || "local"} as ${client.user?.tag}`);
  startRequestAlerts(client, config.discord.guildId);
  const alertDir = process.env.REQUEST_ALERT_DIR || (process.env.REQUESTS_CHANNEL_ID ? "/request-alerts" : undefined);
  if (client.user && alertDir) {
    void applyAvatar(client.user, alertDir).catch(() =>
      console.warn("Discord avatar update failed. Check the alerts mount and Discord access."));
  }
  const announcer = createReleaseAnnouncer(client, config);
  startArrWebhookServer({ config, announcer });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
