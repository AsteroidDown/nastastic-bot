import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { RadarrMovieLookup, RadarrSearchResult } from "../arr/radarr.js";
import type { SonarrSeriesLookup, SonarrSearchResult, SonarrSearchScope } from "../arr/sonarr.js";

type Result = RadarrSearchResult | SonarrSearchResult;
type Match = RadarrMovieLookup | SonarrSeriesLookup;

function poster(match: Match) {
  for (const image of match.images ?? []) {
    if (!image || typeof image !== "object" || !("coverType" in image) || image.coverType !== "poster") continue;
    const raw = "remoteUrl" in image ? image.remoteUrl : "url" in image ? image.url : null;
    if (typeof raw !== "string" || !URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.protocol === "https:" && ["image.tmdb.org","artworks.thetvdb.com","images.thetvdb.com","thetvdb.com"].includes(url.host))
      return url.origin + url.pathname;
  }
}

// Separate immutable events prevent a reader acknowledging an old state from deleting a newer one.
export function trackRequest(requester: string, match: Match, quality: string, scope?: SonarrSearchScope,
  directory = process.env.REQUEST_ALERT_DIR || (process.env.REQUESTS_CHANNEL_ID ? "/request-alerts" : "")) {
  const id = randomUUID();
  const event = {
    id, requester: requester.slice(0,128), quality: quality.slice(0,128),
    createdAt: new Date().toISOString(),
    mediaId: "tvdbId" in match ? "show:" + match.tvdbId : "movie:" + match.tmdbId,
    title: match.title.slice(0,512), year: match.year || 0, poster: poster(match),
    season: scope?.scope === "season" ? scope.seasonNumber : scope?.scope
  };
  let revision = 0;
  async function publish(status: Result["status"] | "searching" | "failed") {
    if (!directory) return;
    const path = join(directory, `discord-${id}-${++revision}.event`);
    const tmp = path + ".tmp";
    try {
      const file = await open(tmp, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({...event, revision, status}));
        // The private mount is shared by two containers running under different UIDs.
        await file.chmod(0o644);
      } finally {
        await file.close();
      }
      await rename(tmp, path);
    } catch {
      await unlink(tmp).catch(()=>{});
      console.warn("Could not queue Discord request history. Check the shared alerts mount.");
    }
  }
  return async function run<T extends Result>(search: () => Promise<T>) {
    await publish("searching");
    try {
      const result = await search();
      await publish(result.status);
      return result;
    } catch (error) {
      await publish("failed");
      throw error;
    }
  };
}
