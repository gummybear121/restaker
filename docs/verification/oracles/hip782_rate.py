"""Independent oracle for the HIP-782 network rate, using Python's decimal module.

Mirrors EndOfStakingPeriodUpdater.rescaledPerHbarRewardRate @51e42c3:
  ratio      = clamp(unreserved, 0, threshold) / threshold     (MathContext(8, DOWN))
  factor     = ratio * (2 - ratio)                              (exact)
  stakeScale = 1 if maxStakeRewarded >= T else maxStakeRewarded / T  (MathContext(8, DOWN))
  rate       = trunc(maxRate * factor * stakeScale)             (exact, then longValue)
  rate       = 0 if T < 1e8 tinybar
"""
from decimal import Decimal, Context, ROUND_DOWN

DIV = Context(prec=8, rounding=ROUND_DOWN)
EXACT = Context(prec=200, rounding=ROUND_DOWN)

TH = 8_500_000_000_000_000
MAXSR = 650_000_000_000_000_000
RATE = 6849


def div8(p, q):
    return DIV.divide(Decimal(p), Decimal(q))


def rate(T, u, th=TH, maxsr=MAXSR, max_rate=RATE):
    ratio = div8(min(max(u, 0), th), th) if th > 0 else Decimal(1)
    factor = EXACT.multiply(ratio, EXACT.subtract(Decimal(2), ratio))
    scale = Decimal(1) if maxsr >= T else div8(maxsr, T)
    r = EXACT.multiply(EXACT.multiply(Decimal(max_rate), factor), scale)
    r = int(r.to_integral_value(rounding=ROUND_DOWN))
    return 0 if T < 100_000_000 else r


H = 100_000_000
cases = [
    ("mainnet 2026-12-04 period: T=8,962,540,421 HBAR, 0.0.800 above threshold", 8_962_540_421 * H, 9_791_158_348_215_106),
    ("T at max_stake_rewarded, full reserve", MAXSR, TH),
    ("T below max_stake_rewarded, full reserve", 5_000_000_000 * H, TH * 2),
    ("b = 0.5 (42.5M unreserved)", 5_000_000_000 * H, 4_250_000_000_000_000),
    ("75M unreserved, T=8,602,426,730 HBAR", 8_602_426_730 * H, 7_500_000_000_000_000),
    ("60M unreserved, T=8,962,540,421 HBAR + 12345678 tinybar", 8_962_540_421 * H + 12_345_678, 6_000_000_000_000_000),
    ("1 tinybar unreserved", 8_962_540_421 * H, 1),
    ("empty reserve", 8_962_540_421 * H, 0),
    ("negative unreserved clamps to 0", 8_962_540_421 * H, -5),
    ("T under 1 HBAR pays nothing", 99_999_999, TH),
    ("huge T: 50B HBAR", 50_000_000_000 * H, TH),
]
for name, T, u in cases:
    print(f'  ["{name}", {T}n, {u}n, {rate(T, u)}n],')

print()
for p, q in [(1, 3), (2, 3), (650_000_000_000_000_000, 896_254_042_100_000_000), (7_500_000_000_000_000, TH), (10, 4), (123_456_789_123, 1), (1, 7_000_000_000)]:
    d = div8(p, q)
    sign, digits, exp = d.as_tuple()
    unscaled = int("".join(map(str, digits)))
    print(f'  [{p}n, {q}n, "{d}"],')
