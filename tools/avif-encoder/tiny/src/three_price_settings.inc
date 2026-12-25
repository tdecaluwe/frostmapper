// Knots at x = 1, 7/8 .. 0, in sixteenths of an octave. The prices come from bench/three_price/settings_curve.py, near 1 set by
// size at equal work; the targets from fit_budgets.py, so that both readings together spend the curve.
inline constexpr int16_t speed_target[curve_knots] = {24, 50, 67, 78, 89, 101, 113, 131, 141};   // tile work over 65536 units
inline constexpr int16_t effort_price[curve_knots] = {-128, -151, -168, -189, -208, -229, -253, -283, -314};   // exponent of price_q32
inline constexpr int price_end = -113;   // the dearest price
