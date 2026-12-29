import { trackRequest } from "./history.js";
import {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextBasedChannel,
  type User
} from "discord.js";
import { type AppConfig, resolveQuality } from "../config.js";
import { RadarrClient, type RadarrMovieLookup, type RadarrSearchResult } from "../arr/radarr.js";
import {
  SonarrClient,
  type SonarrReleaseOption,
  type SonarrSearchResult,
  type SonarrSearchScope,
  type SonarrSeriesLookup
} from "../arr/sonarr.js";
import { ArrApiError, ArrRequestError } from "../arr/http.js";
import { parseMovieRequest, parseShowRequest } from "../parsing/requests.js";

type BotServices = {
  config: AppConfig;
  radarr: RadarrClient;
  sonarr: SonarrClient;
};

type PendingSelection =
  | {
      kind: "movie";
      requesterId: string;
      matches: RadarrMovieLookup[];
      quality: string;
      timeout: NodeJS.Timeout;
    }
  | {
      kind: "show";
      requesterId: string;
      matches: SonarrSeriesLookup[];
      quality: string;
      searchScope: SonarrSearchScope;
      timeout: NodeJS.Timeout;
    }
  | {
      kind: "sonarr_release";
      track: ReturnType<typeof trackRequest>;
      requesterId: string;
      title: string;
      seasonNumber: number;
      releases: SonarrReleaseOption[];
      timeout: NodeJS.Timeout;
    };

const NUMBER_REACTIONS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
const MAX_SELECTIONS = 5;
const SELECTION_TTL_MS = 15 * 60 * 1000;

export function createDiscordClient(services: BotServices): Client {
  const pendingSelections = new Map<string, PendingSelection>();
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User]
  });

  client.once(Events.ClientReady, (readyClient) => {
    console.log(`Logged in as ${readyClient.user.tag}`);
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      await handleMessage(message, services, pendingSelections);
    } catch (error) {
      console.error("Failed to handle message", error);
      if (!message.author.bot) {
        await safeReply(message, withSiteNote(formatRequestFailure(error)));
      }
    }
  });

  client.on(Events.MessageReactionAdd, async (reaction, user) => {
    try {
      await handleSelectionReaction(reaction, user, services, pendingSelections);
    } catch (error) {
      console.error("Failed to handle selection reaction", error);
      await notifySelectionFailure(reaction, error);
    }
  });

  return client;
}

async function handleMessage(
  message: Message,
  services: BotServices,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  if (message.author.bot || !message.guildId) return;
  if (message.guildId !== services.config.discord.guildId) return;

  if (message.channelId === services.config.discord.moviesChannelId) {
    if (!hasReadableContent(message)) {
      logRequest("message_content_missing", message, { kind: "movie" });
      await replyWithMissingMessageContentHelp(message);
      return;
    }

    await handleMovieRequest(message, services, pendingSelections);
    return;
  }

  if (message.channelId === services.config.discord.showsChannelId) {
    if (!hasReadableContent(message)) {
      logRequest("message_content_missing", message, { kind: "show" });
      await replyWithMissingMessageContentHelp(message);
      return;
    }

    await handleShowRequest(message, services, pendingSelections);
  }
}

async function handleMovieRequest(
  message: Message,
  services: BotServices,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  const parsed = parseMovieRequest(message.content);
  if (!parsed.ok) {
    logRequest("movie_parse_failed", message, { error: parsed.error });
    await safeReply(message, withSiteNote(parsed.error));
    return;
  }

  const quality = resolveQuality(
    parsed.value.qualityToken,
    services.config.radarr.qualityMap,
    services.config.radarr.defaultQuality
  );
  logRequest("movie_search_started", message, {
    title: parsed.value.title,
    year: parsed.value.year,
    quality
  });
  const matches = await services.radarr.lookupMovies(parsed.value.title, parsed.value.year);
  logRequest("movie_lookup_completed", message, {
    title: parsed.value.title,
    year: parsed.value.year,
    matchCount: matches.length,
    matches: matches.map(formatMovieChoice)
  });

  if (matches.length > 1) {
    logRequest("movie_selection_prompted", message, {
      title: parsed.value.title,
      year: parsed.value.year,
      matchCount: matches.length
    });
    await promptForMovieSelection(message, message.author.id, matches, quality, pendingSelections);
    return;
  }

  const match = matches[0];
  if (!match) {
    logRequest("movie_lookup_empty", message, {
      title: parsed.value.title,
      year: parsed.value.year
    });
    await sendMessage(message, withSiteNote(`Unable to identify ${parsed.value.title}`));
    return;
  }

  logRequest("movie_add_search_started", message, { match: formatMovieChoice(match), quality });
  await sendMessage(message, `Searching for ${formatMovieChoice(match)}...`);
  const track = trackRequest(message.member?.displayName ?? message.author.displayName, match, quality);
  const result = await track(() => services.radarr.addLookupAndSearch(match, quality));
  logRequest("movie_add_search_completed", message, result);
  await sendMessage(message, withSiteNote(formatRadarrResult(result)));
}

async function handleShowRequest(
  message: Message,
  services: BotServices,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  const parsed = parseShowRequest(message.content);
  if (!parsed.ok) {
    logRequest("show_parse_failed", message, { error: parsed.error });
    await safeReply(message, withSiteNote(parsed.error));
    return;
  }

  const quality = resolveQuality(
    parsed.value.qualityToken,
    services.config.sonarr.qualityMap,
    services.config.sonarr.defaultQuality
  );
  const searchScope: SonarrSearchScope =
    parsed.value.scope === "full"
      ? { scope: "full", monitorWholeShow: true }
      : {
          scope: "season",
          seasonNumber: parsed.value.seasonNumber || 1,
          monitorWholeShow: parsed.value.monitorWholeShow
        };
  logRequest("show_search_started", message, {
    title: parsed.value.title,
    year: parsed.value.year,
    quality,
    searchScope
  });
  const matches = await services.sonarr.lookupSeries(parsed.value.title, parsed.value.year);
  logRequest("show_lookup_completed", message, {
    title: parsed.value.title,
    year: parsed.value.year,
    matchCount: matches.length,
    matches: matches.map(formatShowChoice)
  });

  if (matches.length > 1) {
    logRequest("show_selection_prompted", message, {
      title: parsed.value.title,
      year: parsed.value.year,
      matchCount: matches.length,
      searchScope
    });
    await promptForShowSelection(message, message.author.id, matches, quality, searchScope, pendingSelections);
    return;
  }

  const match = matches[0];
  if (!match) {
    logRequest("show_lookup_empty", message, {
      title: parsed.value.title,
      year: parsed.value.year,
      searchScope
    });
    await sendMessage(message, withSiteNote(`Unable to identify ${parsed.value.title}`));
    return;
  }

  logRequest("show_add_search_started", message, { match: formatShowChoice(match), quality, searchScope });
  await sendMessage(message, `Searching for ${formatShowChoice(match)}...`);
  const track = trackRequest(message.member?.displayName ?? message.author.displayName, match, quality, searchScope);
  const result = await track(() => services.sonarr.addLookupAndSearch(match, quality, searchScope));
  logRequest("show_add_search_completed", message, result);
  await handleSonarrSearchResult(message, message.author.id, result, pendingSelections, track);
}

async function promptForMovieSelection(
  message: Message,
  requesterId: string,
  matches: RadarrMovieLookup[],
  quality: string,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  const choices = matches.slice(0, MAX_SELECTIONS);
  const prompt = await sendMessage(message, formatNearMatches(choices.map(formatMovieChoice)));
  storePendingSelection(prompt.id, pendingSelections, {
    kind: "movie",
    requesterId,
    matches: choices,
    quality,
    timeout: createSelectionTimeout(prompt.id, pendingSelections)
  });
  await reactWithChoices(prompt, choices.length);
}

async function promptForShowSelection(
  message: Message,
  requesterId: string,
  matches: SonarrSeriesLookup[],
  quality: string,
  searchScope: SonarrSearchScope,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  const choices = matches.slice(0, MAX_SELECTIONS);
  const prompt = await sendMessage(message, formatNearMatches(choices.map(formatShowChoice)));
  storePendingSelection(prompt.id, pendingSelections, {
    kind: "show",
    requesterId,
    matches: choices,
    quality,
    searchScope,
    timeout: createSelectionTimeout(prompt.id, pendingSelections)
  });
  await reactWithChoices(prompt, choices.length);
}

async function handleSonarrSearchResult(
  message: Message,
  requesterId: string,
  result: SonarrSearchResult,
  pendingSelections: Map<string, PendingSelection>,
  track: ReturnType<typeof trackRequest>
): Promise<void> {
  if (result.status !== "manual_options") {
    await sendMessage(message, withSiteNote(formatSonarrResult(result)));
    return;
  }

  await promptForSonarrReleaseSelection(
    message,
    requesterId,
    result.title,
    result.seasonNumber,
    result.releases,
    pendingSelections,
    track,
    result.comparisonUnavailable
  );
}

async function promptForSonarrReleaseSelection(
  message: Message,
  requesterId: string,
  title: string,
  seasonNumber: number,
  releases: SonarrReleaseOption[],
  pendingSelections: Map<string, PendingSelection>,
  track: ReturnType<typeof trackRequest>,
  comparisonUnavailable = false
): Promise<void> {
  const choices = releases.slice(0, MAX_SELECTIONS);
  const prompt = await sendMessage(message, formatSonarrReleaseOptions(title, seasonNumber, choices, comparisonUnavailable));
  storePendingSelection(prompt.id, pendingSelections, {
    kind: "sonarr_release",
    track,
    requesterId,
    title,
    seasonNumber,
    releases: choices,
    timeout: createSelectionTimeout(prompt.id, pendingSelections)
  });
  await reactWithChoices(prompt, choices.length);
}

async function handleSelectionReaction(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  services: BotServices,
  pendingSelections: Map<string, PendingSelection>
): Promise<void> {
  if (user.bot) return;

  const fullReaction: MessageReaction = reaction.partial ? await reaction.fetch() : reaction;
  const pending = pendingSelections.get(fullReaction.message.id);
  if (!pending || user.id !== pending.requesterId) return;

  const selectedIndex = NUMBER_REACTIONS.indexOf(fullReaction.emoji.name || "");
  if (selectedIndex < 0 || selectedIndex >= pendingSelectionCount(pending)) return;

  clearTimeout(pending.timeout);
  pendingSelections.delete(fullReaction.message.id);

  if (pending.kind === "movie") {
    const match = pending.matches[selectedIndex];
    logSelection("movie_selection_received", fullReaction.message.id, user.id, {
      selection: selectedIndex + 1,
      match: formatMovieChoice(match),
      quality: pending.quality
    });
    await sendMessage(fullReaction.message as Message, `Searching for ${formatMovieChoice(match)}...`);
    const track = trackRequest(user.displayName ?? user.username ?? "Discord user", match, pending.quality);
    const result = await track(() => services.radarr.addLookupAndSearch(match, pending.quality));
    logSelection("movie_selection_completed", fullReaction.message.id, user.id, result);
    await sendMessage(fullReaction.message as Message, withSiteNote(formatRadarrResult(result)));
    return;
  }

  if (pending.kind === "sonarr_release") {
    const release = pending.releases[selectedIndex];
    const shouldOverride = !release.downloadAllowed || release.rejections.length > 0;
    logSelection("sonarr_release_selection_received", fullReaction.message.id, user.id, {
      selection: selectedIndex + 1,
      title: pending.title,
      seasonNumber: pending.seasonNumber,
      release: formatSonarrReleaseChoice(release),
      shouldOverride
    });
    await sendMessage(fullReaction.message as Message, `Grabbing ${release.title}...`);
    await pending.track(async () => {
      await services.sonarr.grabRelease(release, shouldOverride);
      return { status: "found" as const, title: pending.title };
    });
    logSelection("sonarr_release_selection_completed", fullReaction.message.id, user.id, {
      title: pending.title,
      seasonNumber: pending.seasonNumber,
      release: formatSonarrReleaseChoice(release),
      shouldOverride
    });
    await sendMessage(
      fullReaction.message as Message,
      withSiteNote(`${pending.title} - Season ${pending.seasonNumber} sent to the download client!`)
    );
    return;
  }

  const match = pending.matches[selectedIndex];
  logSelection("show_selection_received", fullReaction.message.id, user.id, {
    selection: selectedIndex + 1,
    match: formatShowChoice(match),
    quality: pending.quality,
    searchScope: pending.searchScope
  });
  await sendMessage(fullReaction.message as Message, `Searching for ${formatShowChoice(match)}...`);
  const track = trackRequest(user.displayName ?? user.username ?? "Discord user", match, pending.quality, pending.searchScope);
  const result = await track(() => services.sonarr.addLookupAndSearch(match, pending.quality, pending.searchScope));
  logSelection("show_selection_completed", fullReaction.message.id, user.id, result);
  await handleSonarrSearchResult(fullReaction.message as Message, user.id || pending.requesterId, result, pendingSelections, track);
}

function pendingSelectionCount(pending: PendingSelection): number {
  if (pending.kind === "sonarr_release") {
    return pending.releases.length;
  }

  return pending.matches.length;
}

function storePendingSelection(
  messageId: string,
  pendingSelections: Map<string, PendingSelection>,
  pending: PendingSelection
): void {
  const previous = pendingSelections.get(messageId);
  if (previous) clearTimeout(previous.timeout);
  pendingSelections.set(messageId, pending);
}

function createSelectionTimeout(
  messageId: string,
  pendingSelections: Map<string, PendingSelection>
): NodeJS.Timeout {
  return setTimeout(() => pendingSelections.delete(messageId), SELECTION_TTL_MS);
}

async function reactWithChoices(message: Message, count: number): Promise<void> {
  for (const emoji of NUMBER_REACTIONS.slice(0, count)) {
    await message.react(emoji);
  }
}

async function notifySelectionFailure(reaction: MessageReaction | PartialMessageReaction, error: unknown): Promise<void> {
  try {
    const fullReaction: MessageReaction = reaction.partial ? await reaction.fetch() : reaction;
    const message = fullReaction.message;
    if (message.partial) return;

    await sendMessage(message as Message, withSiteNote(formatRequestFailure(error)));
  } catch (error) {
    console.error("Failed to notify selection failure", error);
  }
}

// Only final replies include the note. Keep search updates and selection prompts concise.
export function withSiteNote(result: string): string {
  const note = "\n\n-# Try <https://nastastic.app> for your next request. Sign in with Plex to browse and track requests.";
  const limit = 2000 - note.length;
  return (result.length > limit ? result.slice(0, limit - 1) + "…" : result) + note;
}

export function formatRequestFailure(error: unknown): string {
  if (error instanceof ArrRequestError) {
    return error.kind === "timeout"
      ? "The media server took too long to respond. Please retry the request."
      : "The connection to the media server was interrupted. Please retry the request.";
  }
  if (error instanceof ArrApiError) {
    return `The media server couldn't complete that request${error.status ? ` (HTTP ${error.status})` : ""}. Please check the bot logs and retry.`;
  }
  return "Something went wrong while processing that request.";
}

function formatNearMatches(matches: string[]): string {
  const options = matches.map((match, index) => `${index + 1}. ${match}`).join("\n");
  return `I couldn't find exactly what you're looking for, is it one of these?\n${options}`;
}

function formatMovieChoice(movie: RadarrMovieLookup): string {
  return `${movie.title} (${movie.year})`;
}

function formatShowChoice(series: SonarrSeriesLookup): string {
  return `${series.title} (${series.year})`;
}

export function formatSonarrReleaseOptions(
  title: string,
  seasonNumber: number,
  releases: SonarrReleaseOption[],
  comparisonUnavailable = false
): string {
  const rejectedCount = releases.filter((release) => release.rejections.length > 0 || !release.downloadAllowed).length;
  const options = releases
    .map((release, index) => `${index + 1}. ${formatSonarrReleaseChoice(release)}`)
    .join("\n");

  return [
    comparisonUnavailable
      ? `The episode search for ${title} - Season ${seasonNumber} failed, so I couldn't compare download sizes. Available season packs are listed below.`
      : `Sonarr found season packs for ${title} - Season ${seasonNumber}, but nothing was grabbed automatically.`,
    rejectedCount > 0
      ? "React with a number to grab one anyway. Rejected releases will be sent as override grabs."
      : "React with a number to grab one manually.",
    options
  ].join("\n");
}

export function formatSonarrReleaseChoice(release: SonarrReleaseOption): string {
  const season = /\bS\d{2,}(?=[ .])/i.exec(release.title);
  const name = season
    ? `${release.title.slice(0, season.index).replace(/[._]/g, " ").trim()} ${season[0].toUpperCase()}`
    : release.title;
  const resolution = /\b(?:480|576|720|1080|2160)p\b/i.exec(release.quality || "")?.[0]
    ?? /\b(?:480|576|720|1080|2160)p\b/i.exec(release.title)?.[0];
  const details = [
    trimDiscordLine(name, 140),
    resolution?.toLowerCase(),
    formatBytes(release.sizeBytes),
    release.episodeCount && release.sizeBytes
      ? `~${formatBytes(release.sizeBytes / release.episodeCount)}/episode`
      : undefined
  ].filter(Boolean);

  return details.join(" | ");
}

function formatRadarrResult(result: RadarrSearchResult): string {
  if (result.status === "already_exists") {
    return `${result.title} is already on the server!`;
  }

  if (result.status === "found") {
    return `${result.title} found!`;
  }

  if (result.status === "unreleased") {
    return `${result.title} hasn't released yet but it is being monitored!`;
  }

  return `Unable to find ${result.title} download`;
}

export function formatSonarrResult(result: SonarrSearchResult): string {
  const title = result.seasonNumber !== undefined
    ? `${result.title} - Season ${result.seasonNumber}`
    : result.title;

  if (result.status === "already_exists") {
    return `${title} is already on the server!`;
  }

  if (result.status === "search_failed") {
    return `I couldn't finish the episode search for ${title}, and no matching season packs were found. Please retry the request.`;
  }

  if (result.status === "partial") {
    return `${title}: queued ${result.queuedCount} of ${result.plannedCount} downloads before a grab failed. Retry the request to search for the remaining episodes.`;
  }

  if (result.status === "found") {
    const details = result.strategy === "episodes"
      ? `${result.downloadCount} individual episodes`
      : result.strategy === "pack" ? "season pack" : undefined;
    const size = result.sizeBytes ? ` (${formatBytes(result.sizeBytes)} total)` : "";
    return details ? `${title}: queued ${details}${size}.` : `${title} found!`;
  }

  if (result.status === "unreleased") {
    return `${title} hasn't released yet but it is being monitored!`;
  }

  return `Unable to find ${title} download`;
}

function formatBytes(sizeBytes: number | undefined): string | undefined {
  if (sizeBytes === undefined) return undefined;

  const gib = sizeBytes / 1024 / 1024 / 1024;
  if (gib >= 1) {
    return `${gib.toFixed(1)} GiB`;
  }

  const mib = sizeBytes / 1024 / 1024;
  return `${mib.toFixed(0)} MiB`;
}

function trimDiscordLine(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 3)}...`;
}

function hasReadableContent(message: Message): boolean {
  return message.content.trim().length > 0;
}

async function replyWithMissingMessageContentHelp(message: Message): Promise<void> {
  await safeReply(
    message,
    "I can't read that message yet. Enable the Message Content Intent for this bot in the Discord Developer Portal, then restart me."
  );
}

function logRequest(event: string, message: Message, details: Record<string, unknown>): void {
  console.info(
    `[request] ${JSON.stringify({
      event,
      messageId: message.id,
      channelId: message.channelId,
      userId: message.author.id,
      ...details
    })}`
  );
}

function logSelection(
  event: string,
  messageId: string,
  userId: string | undefined,
  details: Record<string, unknown>
): void {
  console.info(
    `[request] ${JSON.stringify({
      event,
      messageId,
      userId,
      ...details
    })}`
  );
}

async function safeReply(message: Message, content: string): Promise<void> {
  const channel = message.channel as TextBasedChannel;
  if (!channel.isSendable()) return;
  await message.reply(content);
}

async function sendMessage(message: Message, content: string): Promise<Message> {
  const channel = message.channel as TextBasedChannel;
  if (!channel.isSendable()) {
    throw new Error("Cannot send messages to this channel.");
  }

  return channel.send(content);
}
