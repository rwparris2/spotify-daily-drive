import { Page, SimplifiedPlaylist, Track } from '@spotify/web-api-ts-sdk';
import { spotifyClient } from './SpotifyClient.js';
import { getCachedPlaylistTracks, setCachedPlaylistTracks } from './SpotifyPlaylistTracksCache.js';
import { fetchListenBrainzRadio, fetchListenBrainzRecommendations } from './ListenBrainz.js';
import _ from 'lodash';
import { SPOTIFY_PLAYLIST_ID } from './config.js';
import { filterBannedTracks, isTrackBanned, loadBannedArtists } from './BannedArtists.js';
import type { SourcedTrack } from './DailyDrivePlaylistItem.js';
import { isBlockedByHistory, loadTrackHistory, todayUtc } from './TrackHistory.js';

async function fetchAllPlaylists<T>(): Promise<SimplifiedPlaylist[]> {
  const pageSize = 50;
  let currentPage = 0;
  let hasNextPage = true;

  let results: SimplifiedPlaylist[] = [];
  while (hasNextPage) {
    try {
      const page = await spotifyClient.currentUser.playlists.playlists(
        pageSize,
        currentPage * pageSize,
      );
      results = [...results, ...page.items];
      hasNextPage = !!page.next;
      currentPage += 1;
    } catch (e) {
      console.error('Error fetching playlists', e);
      hasNextPage = false;
    }
  }

  // Excluding the target playlist prevents yesterday's Daily Drive from seeding today's.
  results = results.filter((p) => p.id != SPOTIFY_PLAYLIST_ID);

  // Since Nov 2024 Spotify restricts /playlists/{id}/items to playlists owned by the
  // authenticated user; followed playlists (artists, labels, other users) 403.
  const me = await spotifyClient.currentUser.profile();
  results = results.filter((p) => p.owner?.id === me.id);

  return results;
}

type PlaylistItemsPage = Page<{ item?: Track | null; track?: Track | null }>;

async function fetchSongsFromPlayList(
  playlist: SimplifiedPlaylist,
): Promise<{ tracks: Track[]; complete: boolean }> {
  const pageSize = 50;
  let currentPage = 0;
  let hasNextPage = true;
  let complete = true;

  let results: Track[] = [];
  while (hasNextPage) {
    try {
      const page = await spotifyClient.makeRequest<PlaylistItemsPage>(
        'GET',
        `playlists/${playlist.id}/items?limit=${pageSize}&offset=${currentPage * pageSize}`,
      );
      const pageTracks = page.items
        .map((x) => x.item ?? x.track)
        .filter((t): t is Track => t != null && t.type === 'track');
      results = [...results, ...pageTracks];
      hasNextPage = !!page.next;
      currentPage += 1;
    } catch (e) {
      console.error(
        `Error fetching playlist songs from "${playlist.name}" (id=${playlist.id}, owner=${playlist.owner?.id})`,
        e,
      );
      hasNextPage = false;
      complete = false;
    }
  }

  return { tracks: results, complete };
}

const PER_SOURCE_TRACK_COUNT = 25;

async function playlistTracks(): Promise<SourcedTrack[]> {
  const playlists = await fetchAllPlaylists();
  const playlistsToFetch = _.sampleSize(playlists, 5);
  let results: SourcedTrack[] = [];
  for (const p of playlistsToFetch) {
    const source = `user playlist - ${p.name}`;
    const cached = await getCachedPlaylistTracks(p.id, p.snapshot_id);
    if (cached) {
      console.log(`Cache hit for ${p.name} (${cached.length} tracks)`);
      results = [
        ...results,
        ...cached.map((track): SourcedTrack => ({ kind: 'track', track, source })),
      ];
      continue;
    }
    const { tracks, complete } = await fetchSongsFromPlayList(p);
    if (complete) {
      try {
        await setCachedPlaylistTracks(p.id, p.snapshot_id, tracks);
      } catch (e) {
        console.error(
          `Failed to persist cache for playlist "${p.name}" (${p.id}):`,
          (e as Error).message,
        );
      }
    }
    results = [
      ...results,
      ...tracks.map((track): SourcedTrack => ({ kind: 'track', track, source })),
    ];
  }
  return _(results)
    .chain()
    .uniqBy((t) => t.track.id)
    .sampleSize(PER_SOURCE_TRACK_COUNT)
    .value();
}

async function topTracks(): Promise<SourcedTrack[]> {
  const terms = ['short_term', 'medium_term', 'long_term'] as const;
  const allTopItems: SourcedTrack[] = [];
  for (const term of terms) {
    try {
      const page = await spotifyClient.currentUser.topItems('tracks', term, 50);
      for (const track of page.items) {
        allTopItems.push({ kind: 'track', track, source: `top track - ${term}` });
      }
    } catch (e) {
      console.error(`Error fetching topTracks ${term}`, e);
    }
  }

  return _(allTopItems)
    .chain()
    .uniqBy((t) => t.track.id)
    .sampleSize(PER_SOURCE_TRACK_COUNT)
    .value();
}

async function recentlyPlayedTracks(): Promise<SourcedTrack[]> {
  let tracks: Track[] = [];
  try {
    tracks = await spotifyClient.player
      .getRecentlyPlayedTracks(50)
      .then((page) => page.items)
      .then((items) => items.map((i) => i.track));
  } catch (e) {
    console.error('Error fetching recently played tracks', e);
  }

  return _(tracks)
    .chain()
    .uniqBy((t) => t.id)
    .map((track): SourcedTrack => ({ kind: 'track', track, source: 'recently listened' }))
    .sampleSize(PER_SOURCE_TRACK_COUNT)
    .value();
}

async function savedTracks(): Promise<SourcedTrack[]> {
  let totalSavedTracks = 0;
  try {
    totalSavedTracks = await spotifyClient.currentUser.tracks.savedTracks(1).then((r) => r.total);
  } catch (e) {
    console.error('Error fetching saved tracks', e);
  }

  const pageSize = 5;
  const pages = Math.ceil(totalSavedTracks / pageSize);
  const pagesToFetch = _.sampleSize(_.range(0, pages), 5);
  let results: Track[] = [];
  for (const pageNumber of pagesToFetch) {
    try {
      const savedTracks = await spotifyClient.currentUser.tracks
        .savedTracks(pageSize, pageNumber * pageSize)
        .then((tracks) => tracks.items)
        .then((tracks) => tracks.map((t) => t.track));
      results = [...results, ...savedTracks];
    } catch (e) {
      console.error('Error fetching saved tracks page', pageNumber, e);
    }
  }

  return _(results)
    .chain()
    .uniqBy((t) => t.id)
    .map((track): SourcedTrack => ({ kind: 'track', track, source: 'saved track' }))
    .sampleSize(PER_SOURCE_TRACK_COUNT)
    .value();
}

export async function fetchSpotifyTracks(options: {
  numberOfTracks: number;
}): Promise<SourcedTrack[]> {
  const [playlistResults, topResults, recentResults, savedResults, listenBrainzResults] =
    await Promise.all([
      playlistTracks(),
      topTracks(),
      recentlyPlayedTracks(),
      savedTracks(),
      fetchListenBrainzRecommendations({ numberOfTracks: PER_SOURCE_TRACK_COUNT }),
    ]);

  const banned = await loadBannedArtists();

  // Seed radio only from tracks that survive the ban list, or banned artists pull in their neighbours.
  const radioSeeds: Track[] = [...playlistResults, ...topResults, ...recentResults, ...savedResults]
    .map((st) => st.track)
    .filter((track) => !isTrackBanned(track, banned));

  const radioResults = await fetchListenBrainzRadio({
    seedTracks: radioSeeds,
    numberOfTracks: PER_SOURCE_TRACK_COUNT,
  });

  const allAvailableTracks = [
    ...playlistResults,
    ...topResults,
    ...recentResults,
    ...savedResults,
    ...listenBrainzResults,
    ...radioResults,
  ];

  // Drop banned artists before sampling so they don't consume target slots.
  const { kept, removed } = filterBannedTracks(allAvailableTracks, banned);
  if (removed.length > 0) {
    const artists = _.uniq(removed.flatMap((t) => t.track.artists.map((a) => a.name)));
    console.log(`Filtered ${removed.length} track(s) by banned artist(s): ${artists.join(', ')}`);
  }

  const pool = _.uniqBy(
    kept.filter((t) => !!t.track),
    (t) => t.track.id,
  );
  const history = await loadTrackHistory();
  const today = todayUtc();
  const [fresh, repeats] = _.partition(
    pool,
    (t) => !isBlockedByHistory(history, t.track.id, today),
  );
  const picked = _.sampleSize(fresh, options.numberOfTracks);

  // Too few fresh tracks: top up with recent repeats rather than ship a short playlist.
  const shortfall = options.numberOfTracks - picked.length;
  if (shortfall > 0 && repeats.length > 0) {
    const topUp = _.sampleSize(repeats, shortfall);
    console.log(
      `Only ${fresh.length} fresh track(s); topped up with ${topUp.length} recent repeat(s)`,
    );
    return _.shuffle([...picked, ...topUp]);
  }
  if (repeats.length > 0) {
    console.log(`Skipped ${repeats.length} track(s) played yesterday or twice this week`);
  }
  return picked;
}
