import { MOCK_NEIGHBORHOODS } from "../data/neighborhoods";
import type { CandyTag, CandyType, Comment, House, Rating } from "../types";
import { isCandyTag, isCandyType } from "../types/candy";
import { formatHouseName } from "./address";
import { getSeedHouses } from "./catalog";
import {
  applyUserRatingsToHouses,
  createRating,
  isValidStarRatingScore,
  scoresFromStars,
} from "./ratings";
import { getSupabaseBrowser } from "./supabase";
import {
  PINNED_NEIGHBORHOOD_ID,
  buildUserHouse,
  neighborhoodIdAt,
  normalizeLongitude,
} from "./user-houses";

type HouseRow = {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  neighborhood_id: string;
  candy_types: string[] | null;
  candy_tags: string[] | null;
  photo_emoji: string | null;
  rating_count: number;
  avg_quality: number;
  avg_variety: number;
  avg_quantity: number;
  avg_overall: number;
};

type CommentRow = {
  id: string;
  house_id: string;
  author_name: string;
  body: string;
  created_at: string;
  overall: number;
};

type RatingRow = {
  id: string;
  house_id: string;
  quality: number;
  variety: number;
  quantity: number;
  overall: number;
  author_name: string | null;
  comment: string | null;
  created_at: string;
};

type Listener = () => void;

const listeners = new Set<Listener>();
let snapshot: House[] | null = null;
let seedCache: House[] | null = null;
let remoteStarted = false;
let refreshQueue: Promise<void> = Promise.resolve();

function seedHouses(): House[] {
  seedCache ??= getSeedHouses().filter(
    (house) => Number.isFinite(house.lat) && Number.isFinite(house.lng),
  );
  return seedCache;
}

function asCandyTypes(values: string[] | null): CandyType[] {
  return (values ?? []).filter(isCandyType);
}

function asCandyTags(values: string[] | null): CandyTag[] {
  return (values ?? []).filter(isCandyTag);
}

function commentsByHouse(rows: readonly CommentRow[]): Map<string, Comment[]> {
  const grouped = new Map<string, Comment[]>();
  for (const row of rows) {
    const comment: Comment = {
      id: row.id,
      authorName: row.author_name,
      text: row.body,
      createdAt: row.created_at,
      overall: row.overall,
    };
    const list = grouped.get(row.house_id) ?? [];
    list.push(comment);
    grouped.set(row.house_id, list);
  }
  return grouped;
}

function toRating(row: RatingRow): Rating | null {
  if (
    typeof row.id !== "string" ||
    typeof row.house_id !== "string" ||
    typeof row.quality !== "number" ||
    typeof row.variety !== "number" ||
    typeof row.quantity !== "number" ||
    typeof row.overall !== "number" ||
    typeof row.created_at !== "string"
  ) {
    return null;
  }

  return {
    id: row.id,
    houseId: row.house_id,
    quality: row.quality,
    variety: row.variety,
    quantity: row.quantity,
    overall: row.overall,
    createdAt: row.created_at,
    authorName: row.author_name ?? undefined,
    comment: row.comment ?? undefined,
  };
}

function housesFromRows(
  houseRows: readonly HouseRow[],
  commentRows: readonly CommentRow[],
  ratingRows: readonly RatingRow[],
): House[] {
  const comments = commentsByHouse(commentRows);
  const houses = houseRows.map((row): House => ({
    id: row.id,
    name: row.name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    neighborhoodId: row.neighborhood_id,
    candyTypes: asCandyTypes(row.candy_types),
    candyTags: asCandyTags(row.candy_tags),
    photoEmoji: row.photo_emoji ?? undefined,
    ratingCount: row.rating_count,
    averages: {
      quality: row.avg_quality,
      variety: row.avg_variety,
      quantity: row.avg_quantity,
      overall: row.avg_overall,
    },
    comments: comments.get(row.id) ?? [],
  }));

  const ratings = ratingRows.flatMap((row) => {
    const rating = toRating(row);
    return rating ? [rating] : [];
  });

  return applyUserRatingsToHouses(houses, ratings).filter(
    (house) => Number.isFinite(house.lat) && Number.isFinite(house.lng),
  );
}

async function fetchRemoteHouses(): Promise<House[] | null> {
  const supabase = getSupabaseBrowser();
  if (!supabase) {
    return null;
  }

  const [houses, comments, ratings] = await Promise.all([
    supabase.from("houses").select("*").order("id"),
    supabase.from("comments").select("*").order("created_at"),
    supabase.from("ratings").select("*").order("created_at"),
  ]);

  if (houses.error || comments.error || ratings.error) {
    return null;
  }

  return housesFromRows(
    (houses.data ?? []) as HouseRow[],
    (comments.data ?? []) as CommentRow[],
    (ratings.data ?? []) as RatingRow[],
  );
}

function publish(next: House[]): void {
  snapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

function enqueueRefresh(): Promise<boolean> {
  let ok = false;
  const run = refreshQueue.then(async () => {
    try {
      const next = await fetchRemoteHouses();
      if (!next) {
        ok = false;
        return;
      }
      ok = true;
      publish(next);
    } catch {
      ok = false;
    }
  });
  refreshQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run.then(() => ok);
}

function startRemoteLoad(): void {
  if (remoteStarted || typeof window === "undefined") {
    return;
  }

  remoteStarted = true;
  void enqueueRefresh();
}

export function subscribeMapHouses(listener: Listener): () => void {
  startRemoteLoad();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Houses from Supabase once loaded. Until then, the local seed keeps the first paint stable. */
export function getMapHouses(): House[] {
  if (typeof window !== "undefined") {
    startRemoteLoad();
  }

  return snapshot ?? seedHouses();
}

export async function savePinnedHouse(input: {
  streetNumber: string;
  streetName: string;
  lat: number;
  lng: number;
  candyTags: readonly string[];
  stars: number;
}): Promise<{ ok: true; houseId: string } | { ok: false; reason: "invalid" | "storage" }> {
  const name = formatHouseName(input.streetNumber, input.streetName);
  const stars = input.stars;
  if (!name || !Number.isInteger(stars) || stars < 1 || stars > 5) {
    return { ok: false, reason: "invalid" };
  }

  const lng = normalizeLongitude(input.lng);
  const house = buildUserHouse({
    name,
    address: name,
    lat: input.lat,
    lng,
    candyTags: input.candyTags,
    neighborhoodId: neighborhoodIdAt(input.lat, lng, MOCK_NEIGHBORHOODS),
  });

  if (!house || (house.candyTags?.length ?? 0) === 0) {
    return { ok: false, reason: "invalid" };
  }

  const supabase = getSupabaseBrowser();
  if (!supabase) {
    return { ok: false, reason: "storage" };
  }

  const createdAt = new Date().toISOString();
  const inserted = await supabase.from("houses").insert({
    id: house.id,
    name: house.name,
    address: house.address,
    lat: house.lat,
    lng: house.lng,
    neighborhood_id: house.neighborhoodId,
    candy_types: [],
    candy_tags: house.candyTags ?? [],
    photo_emoji: house.photoEmoji ?? "🎃",
    source: "user",
    created_at: createdAt,
    rating_count: 0,
    avg_quality: 0,
    avg_variety: 0,
    avg_quantity: 0,
    avg_overall: 0,
  });

  if (inserted.error) {
    return { ok: false, reason: "storage" };
  }

  const rating = createRating(
    { houseId: house.id, ...scoresFromStars(stars) },
    { id: `rating-${house.id}-${crypto.randomUUID()}` },
  );
  const rated = await supabase.from("ratings").insert({
    id: rating.id,
    house_id: rating.houseId,
    quality: rating.quality,
    variety: rating.variety,
    quantity: rating.quantity,
    overall: rating.overall,
    author_name: rating.authorName ?? null,
    comment: rating.comment ?? null,
    created_at: rating.createdAt,
  });

  if (rated.error) {
    return { ok: false, reason: "storage" };
  }

  await enqueueRefresh();
  return { ok: true, houseId: house.id };
}

function isWholeScore(value: number): boolean {
  return isValidStarRatingScore(value);
}

/**
 * Save quality, variety, and quantity for a house already on the map.
 * Optional comment is stored with the rating and shown on the house screen.
 */
export async function submitHouseRating(input: {
  houseId: string;
  quality: number;
  variety: number;
  quantity: number;
  comment?: string;
  authorName?: string;
}): Promise<boolean> {
  if (
    !isWholeScore(input.quality) ||
    !isWholeScore(input.variety) ||
    !isWholeScore(input.quantity)
  ) {
    return false;
  }

  if (!getMapHouses().some((house) => house.id === input.houseId)) {
    return false;
  }

  const supabase = getSupabaseBrowser();
  if (!supabase) {
    return false;
  }

  const rating = createRating(
    {
      houseId: input.houseId,
      quality: input.quality,
      variety: input.variety,
      quantity: input.quantity,
      comment: input.comment?.slice(0, 280),
      authorName: input.authorName?.trim() || "You",
    },
    { id: `rating-${input.houseId}-${crypto.randomUUID()}` },
  );
  const saved = await supabase.from("ratings").insert({
    id: rating.id,
    house_id: rating.houseId,
    quality: rating.quality,
    variety: rating.variety,
    quantity: rating.quantity,
    overall: rating.overall,
    author_name: rating.authorName ?? null,
    comment: rating.comment ?? null,
    created_at: rating.createdAt,
  });

  if (saved.error) {
    return false;
  }

  return enqueueRefresh();
}

/** Add one 1–5 star review for a house that is already on the map. */
export async function rateHouse(houseId: string, stars: number): Promise<boolean> {
  if (!Number.isFinite(stars)) {
    return false;
  }

  return submitHouseRating({
    houseId,
    ...scoresFromStars(stars),
  });
}
