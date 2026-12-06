// The radar's model: one sealed snapshot in, one ranked board out.
//
// The idea in one line: protocols that already trade price themselves, so a
// protocol that has not launched yet is worth roughly what its trading peers
// are worth per dollar of TVL, tilted by its own momentum and track record.
//
//   implied = TVL x peerMultiple x growthFactor x maturityFactor
//             x chainFactor x stabilityFactor
//
// - peerMultiple is the median market-cap / TVL of the live-token protocols
//   in the same family of categories, computed from the snapshot itself.
//   Ratios are winsorised to [0.02, 5] so one micro-cap cannot set a price.
//   A category with at least four live peers prices itself; a thinner
//   category borrows its family's median; a family with too few peers falls
//   back to the whole market's median. Exchange tokens are never peers:
//   an exchange's market cap is not a protocol launch price. Each row also
//   carries the peer group's 25th and 75th percentile multiples, so the
//   board quotes a valuation range, not just a point.
// - growthFactor reads the protocol's own seven-day TVL change, clamped to
//   [-40, +80] percent and half-weighted — but asymmetrically: gains past
//   +25 percent are quarter-weighted, because an inflow that large in one
//   week is likelier rented incentive capital than organic growth, while
//   outflows count in full.
// - maturityFactor grows from 0.75 to 1.10 over four years of operating
//   without a token: a protocol that has run for years tokenless has a
//   record a launch price can stand on; a three-week-old one has less.
// - chainFactor prices deployment concentration: a protocol live on one
//   chain carries that chain's whole failure risk (0.94); breadth across
//   five or more chains earns 1.01.
// - stabilityFactor prices how mercenary a category's pre-token TVL is:
//   the median absolute seven-day TVL swing of the category's tokenless
//   protocols. Categories whose TVL churns (median swing past 4 percent)
//   are discounted down to a floor of 0.92 — that TVL leaves faster.
// - confidence scores the row's own evidence, 0 to 100: how direct and how
//   deep its peer group is, how tightly those peers agree, whether the
//   snapshot knows its age and momentum, and whether it clears the floor.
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

export const MODEL_VERSION = 'peer-multiple-2';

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
const SPIKE_START = 25;
const SPIKE_WEIGHT = 0.25;
const CHAIN_FACTORS = [0.94, 0.94, 0.97, 0.99, 1.0];
const CHAIN_WIDE = 1.01;
const CHURN_FREE_PCT = 4;
const CHURN_WEIGHT = 0.008;
const CHURN_FLOOR = 0.92;
const CHURN_MIN_GROUP = 8;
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

/** A quantile of a non-empty list by linear interpolation on a sorted copy. */
function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const at = q * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/** Where a multiple came from, so the dashboard can say it out loud. */
export type MultipleSource = 'category' | 'family' | 'market';

export interface Multiple {
  value: number;
  p25: number;
  p75: number;
  source: MultipleSource;
  peers: number;
}

/** Every peer multiple the snapshot supports: per category, per family, and the market's. */
export interface PeerMultiples {
  byCategory: Map<string, Multiple>;
  byFamily: Map<string, Multiple>;
  market: Multiple;
  families: { family: string; multiple: number; p25: number; p75: number; peers: number }[];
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
  const describe = (ratios: number[], source: MultipleSource): Multiple => ({
    value: median(ratios),
    p25: quantile(ratios, 0.25),
    p75: quantile(ratios, 0.75),
    source,
    peers: ratios.length,
  });
  const byCategory = new Map<string, Multiple>();
  for (const [cat, ratios] of perCategory) {
    if (ratios.length >= MIN_PEERS) byCategory.set(cat, describe(ratios, 'category'));
  }
  const byFamily = new Map<string, Multiple>();
  for (const [fam, ratios] of perFamily) {
    if (ratios.length >= MIN_PEERS) byFamily.set(fam, describe(ratios, 'family'));
  }
  const market: Multiple = all.length > 0
    ? describe(all, 'market')
    : { value: 0.2, p25: 0.2, p75: 0.2, source: 'market', peers: 0 };
  const families = [...perFamily.entries()]
    .filter(([, ratios]) => ratios.length >= MIN_PEERS)
    .map(([family, ratios]) => ({
      family,
      multiple: median(ratios),
      p25: quantile(ratios, 0.25),
      p75: quantile(ratios, 0.75),
      peers: ratios.length,
    }))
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

/** How violently a group's pre-token TVL moves in a week: the stickiness evidence. */
export interface Churn {
  /** Median absolute seven-day TVL change, in percent, of the group used. */
  medianAbsPct: number;
  groupSize: number;
  source: 'category' | 'family' | 'market';
}

/**
 * The churn of every category, family and the whole pre-token market, from
 * the tokenless protocols themselves: a category's own members show whether
 * its TVL stays or leaves, which is exactly what a launch price stands on.
 */
export function churnGroups(snapshot: Snapshot): {
  byCategory: Map<string, Churn>;
  byFamily: Map<string, Churn>;
  market: Churn;
} {
  const perCategory = new Map<string, number[]>();
  const perFamily = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
    if (!recordsNoToken(p) || p.change_7d === null) continue;
    const swing = Math.abs(p.change_7d);
    all.push(swing);
    if (p.category !== null) {
      const list = perCategory.get(p.category) ?? [];
      list.push(swing);
      perCategory.set(p.category, list);
    }
    const fam = familyOf(p.category);
    if (fam !== null) {
      const famList = perFamily.get(fam) ?? [];
      famList.push(swing);
      perFamily.set(fam, famList);
    }
  }
  const byCategory = new Map<string, Churn>();
  for (const [cat, swings] of perCategory) {
    if (swings.length >= CHURN_MIN_GROUP) {
      byCategory.set(cat, { medianAbsPct: median(swings), groupSize: swings.length, source: 'category' });
    }
  }
  const byFamily = new Map<string, Churn>();
  for (const [fam, swings] of perFamily) {
    if (swings.length >= CHURN_MIN_GROUP) {
      byFamily.set(fam, { medianAbsPct: median(swings), groupSize: swings.length, source: 'family' });
    }
  }
  return {
    byCategory,
    byFamily,
    market: { medianAbsPct: all.length > 0 ? median(all) : 0, groupSize: all.length, source: 'market' },
  };
}

/** The churn group one protocol is judged with: its category's, its family's, or the market's. */
export function churnFor(
  p: SnapshotProtocol,
  churn: ReturnType<typeof churnGroups>,
): Churn {
  if (p.category !== null) {
    const own = churn.byCategory.get(p.category);
    if (own !== undefined) return own;
  }
  const fam = familyOf(p.category);
  if (fam !== null) {
    const famChurn = churn.byFamily.get(fam);
    if (famChurn !== undefined) return famChurn;
  }
  return churn.market;
}

/** Deployment breadth, priced: one chain carries one chain's whole risk. */
export function chainFactor(chainCount: number): number {
  if (chainCount >= 5) return CHAIN_WIDE;
  return CHAIN_FACTORS[Math.max(0, Math.min(chainCount, CHAIN_FACTORS.length - 1))]!;
}

/** The scored parts of one protocol's implied value. */
export interface Score {
  implied: number;
  impliedLow: number;
  impliedHigh: number;
  multiple: Multiple;
  growthFactor: number;
  maturityFactor: number;
  chainFactor: number;
  stabilityFactor: number;
  churn: Churn;
  confidence: number;
  age: number | null;
}

/**
 * How much of the evidence behind one row the model trusts, 0 to 100:
 * a direct peer group (30/22/8 by source) deepened by its size (to 20),
 * tightened by how far its middle half agrees (to 20), plus the snapshot
 * knowing the protocol's age and momentum (10 each) and the protocol
 * clearing the watchlist floor on TVL (10, scaled below it).
 */
export function confidenceOf(
  p: SnapshotProtocol,
  multiple: Multiple,
  age: number | null,
  floorUsd: number,
): number {
  let points = multiple.source === 'category' ? 30 : multiple.source === 'family' ? 22 : 8;
  // Depth counts at full weight only for a close peer group: the whole
  // market being deep says nothing about how well it prices this protocol.
  points += multiple.source === 'market' ? Math.min(multiple.peers, 20) * 0.25 : Math.min(multiple.peers, 20);
  const spread = multiple.value > 0 ? (multiple.p75 - multiple.p25) / multiple.value : 1.5;
  points += clamp(20 * (1 - spread / 1.5), 0, 20);
  if (age !== null) points += 10;
  if (p.change_7d !== null) points += 10;
  points += p.tvl_usd >= floorUsd ? 10 : p.tvl_usd >= floorUsd / 5 ? 5 : 2;
  return Math.round(clamp(points, 0, 100));
}

export type ConfidenceTier = 'high' | 'medium' | 'low';

export function confidenceTier(confidence: number): ConfidenceTier {
  return confidence >= 65 ? 'high' : confidence >= 40 ? 'medium' : 'low';
}

/** Score one pre-token protocol from the snapshot's own figures. */
export function score(
  p: SnapshotProtocol,
  asOf: string,
  peers: PeerMultiples,
  churn: ReturnType<typeof churnGroups>,
  floorUsd: number,
): Score {
  const multiple = multipleFor(p, peers);
  const rawGrowth = clamp(p.change_7d ?? 0, GROWTH_MIN, GROWTH_MAX);
  const growthPct = rawGrowth <= SPIKE_START ? rawGrowth : SPIKE_START + (rawGrowth - SPIKE_START) * SPIKE_WEIGHT;
  const growthFactor = 1 + (growthPct / 100) * GROWTH_WEIGHT;
  const age = ageDays(asOf, p.listed_at);
  const ageForModel = age ?? UNKNOWN_AGE_DAYS;
  const maturityFactor = MATURITY_BASE + (Math.min(ageForModel, MATURITY_DAYS) / MATURITY_DAYS) * MATURITY_SPAN;
  const chains = chainFactor(p.chains.length);
  const churnUsed = churnFor(p, churn);
  const stabilityFactor = clamp(1 - Math.max(0, churnUsed.medianAbsPct - CHURN_FREE_PCT) * CHURN_WEIGHT, CHURN_FLOOR, 1);
  const rest = growthFactor * maturityFactor * chains * stabilityFactor;
  const implied = Math.max(1, Math.round(p.tvl_usd * multiple.value * rest));
  const impliedLow = Math.max(1, Math.round(p.tvl_usd * multiple.p25 * rest));
  const impliedHigh = Math.max(implied, Math.round(p.tvl_usd * multiple.p75 * rest));
  return {
    implied,
    impliedLow: Math.min(impliedLow, implied),
    impliedHigh,
    multiple,
    growthFactor,
    maturityFactor,
    chainFactor: chains,
    stabilityFactor,
    churn: churnUsed,
    confidence: confidenceOf(p, multiple, age, floorUsd),
    age,
  };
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

// ------------------------------------------------------- row explanations

const fmtUsdShort = (n: number): string => {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${Math.round(n / 1e3)}K`;
  return `$${Math.round(n)}`;
};
const fmtX = (n: number): string => `${Math.round(n * 100) / 100}x`;
const fmtPct1 = (n: number): string => `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}%`;
/** Lowercase a clause's first letter, unless it opens with an acronym (TVL, …). */
const lowerFirst = (s: string): string =>
  s.length > 1 && /[A-Z]/.test(s[0]!) && /[A-Z]/.test(s[1]!) ? s : s.length > 0 ? s[0]!.toLowerCase() + s.slice(1) : s;

/** Where one protocol stands in its own category's pre-token field, by TVL. */
export function categoryStandings(snapshot: Snapshot): Map<string, { rank: number; count: number }> {
  const byCategory = new Map<string, SnapshotProtocol[]>();
  for (const p of snapshot.protocols) {
    if (!recordsNoToken(p) || p.category === null) continue;
    const list = byCategory.get(p.category) ?? [];
    list.push(p);
    byCategory.set(p.category, list);
  }
  const standings = new Map<string, { rank: number; count: number }>();
  for (const list of byCategory.values()) {
    const sorted = [...list].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));
    sorted.forEach((p, i) => standings.set(p.slug, { rank: i + 1, count: sorted.length }));
  }
  return standings;
}

/**
 * One row's reasoning, assembled from its own figures: the drivers that
 * carry its value, the flags that could break it, and a two-sentence
 * thesis. Every clause is conditional on the row's record — nothing here
 * is written for a protocol the arithmetic has not already scored.
 */
export function explain(
  p: SnapshotProtocol,
  tier: 'watchlist' | 'early',
  s: Score,
  ctx: { rank: number; boardSize: number; marketMultiple: number; floorUsd: number; catRank: number; catCount: number },
): { drivers: string[]; risks: string[]; thesis: string } {
  const drivers: string[] = [];
  const risks: string[] = [];
  const cat = p.category ?? 'uncategorised';
  if (ctx.catRank === 1 && ctx.catCount >= 3) {
    drivers.push(`Largest tokenless ${cat} protocol in the snapshot, at ${fmtUsdShort(p.tvl_usd)} of TVL`);
  }
  if (s.multiple.value >= ctx.marketMultiple * 1.2) {
    drivers.push(
      `Its trading peers price at ${fmtX(s.multiple.value)} of TVL, ${Math.round((s.multiple.value / ctx.marketMultiple - 1) * 100)}% above the market median of ${fmtX(ctx.marketMultiple)}`,
    );
  }
  if (p.change_7d !== null && p.change_7d >= 3) {
    drivers.push(`TVL momentum into the snapshot: ${fmtPct1(p.change_7d)} in seven days`);
  }
  if (s.age !== null && s.age >= 730) {
    drivers.push(`${(s.age / 365).toFixed(1)} years operating without a token — a track record a launch price can stand on`);
  }
  if (p.chains.length >= 5) {
    drivers.push(`Deployed across ${p.chains.length} chains, so no single chain carries the position`);
  }
  if (tier === 'watchlist' && p.tvl_usd >= 3 * ctx.floorUsd) {
    drivers.push(`TVL is ${Math.round(p.tvl_usd / ctx.floorUsd)}x the ${fmtUsdShort(ctx.floorUsd)} watchlist floor`);
  }
  if (drivers.length === 0) {
    drivers.push(`Priced from ${s.multiple.peers} trading peers at ${fmtX(s.multiple.value)} of TVL`);
  }

  if (p.chains.length <= 1) {
    risks.push('Single-chain deployment: one chain\'s failure is the whole position');
  }
  if (s.multiple.source === 'market') {
    risks.push(`No close peer group prices it: the value rests on the whole-market median of ${s.multiple.peers} trading protocols`);
  } else if (s.multiple.peers < 8) {
    risks.push(`Thin peer set: the multiple rests on only ${s.multiple.peers} trading protocols`);
  }
  if (p.change_7d !== null && p.change_7d > SPIKE_START) {
    risks.push(`The ${fmtPct1(p.change_7d)} weekly inflow is spike-sized; gains past +${SPIKE_START}% are quarter-weighted as likely incentive-driven`);
  }
  if (p.change_7d !== null && p.change_7d <= -10) {
    risks.push(`TVL is leaving: ${fmtPct1(p.change_7d)} in the seven days to the snapshot`);
  }
  if (s.stabilityFactor <= 0.97) {
    risks.push(`High-churn group: tokenless ${cat} TVL swings a median ${Math.round(s.churn.medianAbsPct * 10) / 10}% a week, so this TVL has a record of leaving`);
  }
  if (s.age === null) {
    risks.push('Listing date unknown: the maturity term assumes 300 days instead of measuring them');
  } else if (s.age < 365) {
    risks.push(`Young protocol: ${s.age} days operating without a token`);
  }
  if (s.multiple.value <= ctx.marketMultiple * 0.6) {
    risks.push(`Its peers price cheaply (${fmtX(s.multiple.value)} against a ${fmtX(ctx.marketMultiple)} market median), which caps the launch value`);
  }
  if (tier === 'early') {
    risks.push(`Early row: below the ${fmtUsdShort(ctx.floorUsd)} watchlist floor, so the evidence behind it is thinner`);
  }
  if (risks.length === 0) {
    risks.push('No dominant flag: the peer group is direct, the inputs are complete and the TVL is not spiking or leaving');
  }

  const head = ctx.catCount >= 2 && ctx.catRank > 0
    ? `Ranks #${ctx.rank} of ${ctx.boardSize} on this board and #${ctx.catRank} by TVL among ${ctx.catCount} tokenless ${cat} protocols.`
    : `Ranks #${ctx.rank} of ${ctx.boardSize} on this board.`;
  const thesis = `${head} What carries the value: ${lowerFirst(drivers[0]!)}. What could break it: ${lowerFirst(risks[0]!)}.`;
  return { drivers: drivers.slice(0, 3), risks: risks.slice(0, 3), thesis };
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
  chain_factor: number;
  stability_factor: number;
  category_churn_pct: number;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  confidence: number;
  confidence_tier: ConfidenceTier;
  drivers: string[];
  risks: string[];
  thesis: string;
  farm_steps: string[];
}

/** Build the ranked board: the whole watchlist, then the strongest early rows. */
export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const peers = peerMultiples(snapshot);
  const churn = churnGroups(snapshot);
  const standings = categoryStandings(snapshot);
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
    return { p, tier, s: score(p, snapshot.as_of, peers, churn, snapshot.floor_usd) };
  });
  scored.sort((a, b) => b.s.implied - a.s.implied || b.p.tvl_usd - a.p.tvl_usd || (a.p.slug < b.p.slug ? -1 : 1));
  return scored.map(({ p, tier, s }, i) => {
    const standing = standings.get(p.slug) ?? { rank: 0, count: 0 };
    const why = explain(p, tier, s, {
      rank: i + 1,
      boardSize: scored.length,
      marketMultiple: peers.market.value,
      floorUsd: snapshot.floor_usd,
      catRank: standing.rank,
      catCount: standing.count,
    });
    return {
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
      chain_factor: round4(s.chainFactor),
      stability_factor: round4(s.stabilityFactor),
      category_churn_pct: Math.round(s.churn.medianAbsPct * 100) / 100,
      implied_value_usd: s.implied,
      implied_low_usd: s.impliedLow,
      implied_high_usd: s.impliedHigh,
      confidence: s.confidence,
      confidence_tier: confidenceTier(s.confidence),
      drivers: why.drivers,
      risks: why.risks,
      thesis: why.thesis,
      farm_steps: farmSteps(p, s.age),
    };
  });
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
  family_multiples: { family: string; multiple: number; p25: number; p75: number; peers: number }[];
  market_multiple: { multiple: number; p25: number; p75: number; peers: number };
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
    family_multiples: peers.families.map((f) => ({
      family: f.family,
      multiple: round4(f.multiple),
      p25: round4(f.p25),
      p75: round4(f.p75),
      peers: f.peers,
    })),
    market_multiple: {
      multiple: round4(peers.market.value),
      p25: round4(peers.market.p25),
      p75: round4(peers.market.p75),
      peers: peers.market.peers,
    },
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
