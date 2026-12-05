// The radar's model: one sealed snapshot in, one ranked board out.
//
// The idea in one line: protocols that already trade price themselves, so a
// protocol that has not launched yet is worth roughly what its trading peers
// are worth per dollar of TVL, tilted by its own momentum and track record.
//
//   implied = TVL x peerMultiple x growthFactor x maturityFactor
//
// - peerMultiple is the median market-cap / TVL of the live-token protocols
//   in the same family of categories, computed from the snapshot itself.
//   Ratios are winsorised to [0.02, 5] so one micro-cap cannot set a price.
//   A category with at least four live peers prices itself; a thinner
//   category borrows its family's median; a family with too few peers falls
//   back to the whole market's median. Exchange tokens are never peers:
//   an exchange's market cap is not a protocol launch price.
// - growthFactor reads the protocol's own seven-day TVL change, clamped to
//   [-40, +80] percent and half-weighted, so one hot week moves a value by
//   at most 40 percent.
// - maturityFactor grows from 0.75 to 1.10 over four years of operating
//   without a token: a protocol that has run for years tokenless has a
//   record a launch price can stand on; a three-week-old one has less.
//
// No protocol is named anywhere in this file. The same arithmetic scores
// every row, and the dashboard recomputes each row from the same inputs.

/** One protocol record, exactly as the sealed snapshot carries it. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'peer-multiple-1';

/** How many early (below the floor) protocols the board adds to the watchlist. */
export const EARLY_TAKE = 150;

/** How many already-trading protocols the dashboard's contrast view carries. */
export const LIVE_TAKE = 24;

const RATIO_MIN = 0.02;
const RATIO_MAX = 5;
const MIN_PEERS = 4;
const GROWTH_MIN = -40;
const GROWTH_MAX = 80;
const GROWTH_WEIGHT = 0.5;
const MATURITY_BASE = 0.75;
const MATURITY_SPAN = 0.35;
const MATURITY_DAYS = 1460;
const UNKNOWN_AGE_DAYS = 300;
const DAY_MS = 86_400_000;

/**
 * Category families: categories whose live members price alike. Only the
 * grouping is chosen by hand; every multiple inside it is computed from the
 * snapshot at run time.
 */
const FAMILY_OF: Record<string, string> = {
  'Lending': 'Credit',
  'CDP': 'Credit',
  'CDP Manager': 'Credit',
  'Collateral Markets': 'Credit',
  'Uncollateralized Lending': 'Credit',
  'Dexs': 'Trading',
  'Derivatives': 'Trading',
  'Interest Rate Derivatives': 'Trading',
  'Options Vault': 'Trading',
  'Yield': 'Yield',
  'Yield Aggregator': 'Yield',
  'Risk Curators': 'Yield',
  'Onchain Capital Allocator': 'Yield',
  'Basis Trading': 'Yield',
  'Farm': 'Yield',
  'Leveraged Farming': 'Yield',
  'Liquidity Manager': 'Yield',
  'Liquid Staking': 'Staking',
  'Liquid Restaking': 'Staking',
  'Restaking': 'Staking',
  'Staking Pool': 'Staking',
  'Restaked BTC': 'Staking',
  'Anchor BTC': 'Staking',
  'Decentralized BTC': 'Staking',
  'RWA': 'Real-world assets',
  'Bridge': 'Bridges',
  'Canonical Bridge': 'Bridges',
  'Cross Chain Bridge': 'Bridges',
};

/**
 * The family a category prices with, or null when the category belongs to no
 * family: those protocols price at the whole market's median, never at a
 * residual bucket of leftovers (a leftover bucket is not a peer group, and
 * its median prices a chain and a payments app off whoever else was left).
 */
export function familyOf(category: string | null): string | null {
  if (category === null) return null;
  return FAMILY_OF[category] ?? null;
}

/** A protocol records no token when all three token fields are empty. */
export function recordsNoToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whole days from a protocol's listing day to the snapshot's day; null when unknown. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

/** The median of a non-empty list, computed on a sorted copy so runs agree byte for byte. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Where a multiple came from, so the dashboard can say it out loud. */
export type MultipleSource = 'category' | 'family' | 'market';

export interface Multiple {
  value: number;
  source: MultipleSource;
  peers: number;
}

/** Every peer multiple the snapshot supports: per category, per family, and the market's. */
export interface PeerMultiples {
  byCategory: Map<string, Multiple>;
  byFamily: Map<string, Multiple>;
  market: Multiple;
  families: { family: string; multiple: number; peers: number }[];
}

/**
 * The peer multiples, from the snapshot's live-token protocols. A peer must
 * carry both a market cap and a TVL; exchange tokens are excluded because an
 * exchange's cap prices a business, not a protocol launch.
 */
export function peerMultiples(snapshot: Snapshot): PeerMultiples {
  const perCategory = new Map<string, number[]>();
  const perFamily = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
    if (recordsNoToken(p)) continue;
    if (p.category === 'CEX') continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = clamp(p.mcap_usd / p.tvl_usd, RATIO_MIN, RATIO_MAX);
    all.push(ratio);
    if (p.category !== null) {
      const list = perCategory.get(p.category) ?? [];
      list.push(ratio);
      perCategory.set(p.category, list);
    }
    const fam = familyOf(p.category);
    if (fam !== null) {
      const famList = perFamily.get(fam) ?? [];
      famList.push(ratio);
      perFamily.set(fam, famList);
    }
  }
  const byCategory = new Map<string, Multiple>();
  for (const [cat, ratios] of perCategory) {
    if (ratios.length >= MIN_PEERS) byCategory.set(cat, { value: median(ratios), source: 'category', peers: ratios.length });
  }
  const byFamily = new Map<string, Multiple>();
  for (const [fam, ratios] of perFamily) {
    if (ratios.length >= MIN_PEERS) byFamily.set(fam, { value: median(ratios), source: 'family', peers: ratios.length });
  }
  const market: Multiple = { value: all.length > 0 ? median(all) : 0.2, source: 'market', peers: all.length };
  const families = [...perFamily.entries()]
    .filter(([, ratios]) => ratios.length >= MIN_PEERS)
    .map(([family, ratios]) => ({ family, multiple: median(ratios), peers: ratios.length }))
    .sort((a, b) => (a.family < b.family ? -1 : 1));
  return { byCategory, byFamily, market, families };
}

/** The multiple one protocol is priced with: its category's, its family's, or the market's. */
export function multipleFor(p: SnapshotProtocol, peers: PeerMultiples): Multiple {
  if (p.category !== null) {
    const own = peers.byCategory.get(p.category);
    if (own !== undefined) return own;
  }
  const fam = familyOf(p.category);
  if (fam !== null) {
    const famMultiple = peers.byFamily.get(fam);
    if (famMultiple !== undefined) return famMultiple;
  }
  return peers.market;
}

/** The scored parts of one protocol's implied value. */
export interface Score {
  implied: number;
  multiple: Multiple;
  growthFactor: number;
  maturityFactor: number;
  age: number | null;
}

/** Score one pre-token protocol from the snapshot's own figures. */
export function score(p: SnapshotProtocol, asOf: string, peers: PeerMultiples): Score {
  const multiple = multipleFor(p, peers);
  const growthPct = clamp(p.change_7d ?? 0, GROWTH_MIN, GROWTH_MAX);
  const growthFactor = 1 + (growthPct / 100) * GROWTH_WEIGHT;
  const age = ageDays(asOf, p.listed_at);
  const ageForModel = age ?? UNKNOWN_AGE_DAYS;
  const maturityFactor = MATURITY_BASE + (Math.min(ageForModel, MATURITY_DAYS) / MATURITY_DAYS) * MATURITY_SPAN;
  const implied = Math.max(1, Math.round(p.tvl_usd * multiple.value * growthFactor * maturityFactor));
  return { implied, multiple, growthFactor, maturityFactor, age };
}

// ---------------------------------------------------------------- eligibility

/** Categories that are a product of another token, or an exchange: never a launch candidate. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
/** Whole words that mark a wrapped or staked product of a token that already trades. */
const PRODUCT_WORDS = /\b(wrapped|staked|staking)\b/i;
/** Exchange names a product may not begin with: it is the exchange's, not a new launch. */
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
/** A name ending in a version marker is a later pool of a protocol that already exists. */
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/**
 * Whether a below-floor protocol may join the board as an early row: it
 * records no token and is not a wrapped, staked or bridged product of one
 * that trades — the same reading the house gives its watchlist.
 */
export function isEarlyCandidate(p: SnapshotProtocol): boolean {
  if (!recordsNoToken(p)) return false;
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return false;
  if (PRODUCT_WORDS.test(p.name)) return false;
  if (EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x))) return false;
  if (VERSIONED_NAME.test(p.name)) return false;
  return true;
}

// ---------------------------------------------------------------- farm plans

/** How much capital a farm position on this protocol reasonably needs, from its TVL. */
function capitalFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 500;
  if (tvl >= 250_000_000) return 250;
  if (tvl >= 50_000_000) return 150;
  if (tvl >= 10_000_000) return 100;
  return 50;
}

/** How long a position should stay open, from the protocol's age: younger, longer. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 90;
  if (age < 540) return 60;
  return 45;
}

/** The core farming action for a family, in words a reader can act on. */
function coreAction(family: string, name: string, chain: string, capital: number): string {
  switch (family) {
    case 'Credit':
      return `Supply $${capital} of USDC to ${name} on ${chain} as collateral, then borrow about a third of it back and repay within the week, so the wallet shows on both sides of the market. Cost: $${capital} of capital plus roughly $4 of gas. Time: 20 minutes to set up.`;
    case 'Trading':
      return `Trade from the farming wallet on ${name}: spread about $${capital} of swap volume across its main pairs on ${chain} over the first week instead of in a single trade. Cost: roughly $6-10 in fees and slippage on that volume. Time: 15 minutes a day for a week.`;
    case 'Staking':
      return `Stake $${capital} of the chain's native asset through ${name} on ${chain} and keep the staking receipt in the same wallet, unstaked, for the whole campaign. Cost: $${capital} of capital plus about $2 of gas. Time: 10 minutes to set up.`;
    case 'Real-world assets':
      return `Subscribe $${capital} to ${name}'s yield product on ${chain} from the farming wallet and hold the position shares where they land. Cost: $${capital} of capital; sign-up may ask for an email and a wallet signature. Time: 25 minutes including onboarding.`;
    case 'Bridges':
      return `Bridge $${capital} of USDC to ${chain} through ${name}, then make two or three small transactions on the far side so the trip is not one-way. Cost: about $5 in bridge and gas fees. Time: 20 minutes.`;
    case 'Yield':
      return `Deposit $${capital} of USDC into ${name}'s flagship vault or curated market on ${chain} and leave the shares untouched in the wallet. Cost: $${capital} of capital plus about $3 of gas. Time: 15 minutes to set up.`;
    default:
      return `Put $${capital} of USDC to work in ${name}'s main product on ${chain} - a deposit, a mint or a first trade, whichever the app leads with. Cost: $${capital} of capital plus about $3 of gas. Time: 15 minutes to set up.`;
  }
}

/**
 * One protocol's farm plan: six steps, each an action with its cost and its
 * time, derived from the protocol's family, chains, TVL and age. Nothing is
 * written per protocol by hand, so every row's plan follows from its record.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const capital = capitalFor(p.tvl_usd);
  const hold = holdDaysFor(age);
  const weeks = Math.max(4, Math.round(hold / 7));
  const family = familyOf(p.category) ?? 'All protocols';
  return [
    `Set up a wallet used only for farming ${p.name} and write its seed phrase on paper; never reuse an exchange or vault wallet for a points campaign. Cost: nothing beyond a few cents of gas to fund it. Time: 10 minutes, once.`,
    coreAction(family, p.name, chain, capital),
    `Deepen the position once it has settled: add a second position of about a quarter of the first, or use a second feature of the app, so the wallet is not a single-transaction visitor. Cost: about $${Math.round(capital / 4)} more capital plus $2 of gas. Time: 10 minutes, in the second week.`,
    `Repeat one qualifying action every week - a top-up, a swap, a borrow or a vote - for at least ${weeks} weeks, so the wallet builds a history instead of a snapshot-day spike. Cost: about $1-3 of gas a week. Time: 10 minutes a week.`,
    `Hold the position for at least ${hold} days without withdrawing; launch snapshots favour wallets that stayed across several weekly snapshots over wallets that arrived for one. Cost: the capital stays deployed and earns only the protocol's own yield meanwhile. Time: ${hold} days.`,
    `Check ${p.name}'s official site and announcement channels weekly for a points programme or a claim window, and follow only links the protocol itself publishes. Cost: nothing, and never pay a fee to unlock or accelerate a claim. Time: 5 minutes a week.`,
  ];
}

// ---------------------------------------------------------------- the board

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  family: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  tier: 'watchlist' | 'early';
  peer_multiple: number;
  multiple_source: MultipleSource;
  multiple_peers: number;
  growth_factor: number;
  maturity_factor: number;
  implied_value_usd: number;
  farm_steps: string[];
}

/** Build the ranked board: the whole watchlist, then the strongest early rows. */
export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const peers = peerMultiples(snapshot);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, 'watchlist' | 'early'>();
  for (const slug of snapshot.watchlist) {
    if (index.has(slug)) chosen.set(slug, 'watchlist');
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && p.tvl_usd < snapshot.floor_usd && isEarlyCandidate(p))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, EARLY_TAKE);
  for (const p of early) chosen.set(p.slug, 'early');

  const scored = [...chosen.entries()].map(([slug, tier]) => {
    const p = index.get(slug)!;
    return { p, tier, s: score(p, snapshot.as_of, peers) };
  });
  scored.sort((a, b) => b.s.implied - a.s.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));
  return scored.map(({ p, tier, s }, i) => ({
    rank: i + 1,
    slug: p.slug,
    name: p.name,
    category: p.category,
    family: familyOf(p.category) ?? 'All protocols',
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_days: s.age,
    tier,
    peer_multiple: round4(s.multiple.value),
    multiple_source: s.multiple.source,
    multiple_peers: s.multiple.peers,
    growth_factor: round4(s.growthFactor),
    maturity_factor: round4(s.maturityFactor),
    implied_value_usd: s.implied,
    farm_steps: farmSteps(p, s.age),
  }));
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

/** An already-trading protocol, for the dashboard's contrast view. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
}

/** The strongest already-trading protocols by market cap, kept off the board. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !recordsNoToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => b.mcap_usd! - a.mcap_usd! || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_TAKE)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      change_7d: p.change_7d,
    }));
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  family_multiples: { family: string; multiple: number; peers: number }[];
  rows: BoardRow[];
  live: LiveRow[];
}

/** The board and the dashboard's data, from one pass over the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot);
  const live = liveRows(snapshot);
  const peers = peerMultiples(snapshot);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => r.tier === 'early').length,
    live_size: live.length,
    family_multiples: peers.families.map((f) => ({ family: f.family, multiple: round4(f.multiple), peers: f.peers })),
    rows: board,
    live,
  };
  return { board, radar };
}

// ---------------------------------------------------------------- input and gate shape

/** Why a snapshot cannot be scored. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** Parse and validate the sealed snapshot; refuse anything that is not its shape. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot has no as_of date');
  if (typeof o.source !== 'string' || o.source.length === 0) throw new SnapshotError('snapshot has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot has no watchlist');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board fails the gate's shape, or null when it passes: the program refuses to hand in a bad board. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100 to 4000`;
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of board) {
    if (!known.has(r.slug)) return `${r.slug} is not one of the snapshot's protocols`;
    if (seen.has(r.slug)) return `${r.slug} appears twice`;
    seen.add(r.slug);
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  const missing = snapshot.watchlist.filter((s) => !seen.has(s));
  if (missing.length > 0) return `the board misses watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 0; i < byRank.length; i++) {
    if (byRank[i]!.rank !== i + 1) return `rank ${i + 1} is held by ${byRank[i]!.slug} with rank ${byRank[i]!.rank}`;
    if (i > 0 && byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) return `${byRank[i]!.slug} outranks ${byRank[i - 1]!.slug} on value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'every row carries the same implied value: not a ranking';
  }
  return null;
}

/** The dashboard's data as one script: window.RADAR, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
