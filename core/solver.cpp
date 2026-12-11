// fast-charge-bench core: spherical-particle lithium diffusion solver.
//
// PDE (dimensionless sphere r in [0,1], t in hours, I in C-rate = h^-1):
//     x_t = 0.5 * r^-2 (r^2 x_r)_r
//     r = 0 : regularity  r^2 x_r -> 0
//     r = 1 : 0.5 x_r = I/3          (I > 0 charge, I < 0 discharge)
//     SOC   = 3 * integral_0^1 x(r,t) r^2 dr
//
// Finite-volume discretisation on N equal radial shells (cell-centred).
// The discrete balance is conservative: d(SOC)/dt = I exactly.
// Time integration is backward Euler with a tridiagonal (Thomas) solve.
// The "hold" phase enforces x(1,t) = upper bound by solving the scalar
// boundary current I(t) that makes the updated extrapolated surface value
// equal to the limit.
//
// The binary is stateless and speaks JSON over stdin/stdout:
//   {"cmd":"reset",  "N":80,"x0":0.1}
//   {"cmd":"segment","N":80,"profile":[...],"I":2.0,"tau":0.15,
//    "lower":0.02,"upper":0.9}
//   {"cmd":"plan",   "N":80,"profile":[...]| "x0":0.1,
//    "Imax":2.0,"target":0.8,"lower":0.02,"upper":0.9}
//
// `solver --selftest` runs the task's reference scenarios and checks them.
//
// Build: g++ -O2 -std=c++17 -Wall -Wextra -o solver solver.cpp

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

using namespace std;

// ---------------------------------------------------------------------------
// Minimal JSON value / parser / writer (no external dependencies)
// ---------------------------------------------------------------------------

struct JVal {
    enum Type { NUL, BOOL, NUM, STR, ARR, OBJ } type = NUL;
    bool b = false;
    double num = 0.0;
    string str;
    vector<JVal> arr;
    map<string, JVal> obj;

    bool is(const string& k) const { return type == OBJ && obj.count(k) != 0; }
    const JVal& at(const string& k) const {
        static const JVal nullv;
        if (type != OBJ) return nullv;
        auto it = obj.find(k);
        return it == obj.end() ? nullv : it->second;
    }
    double d(const string& k, double def = 0.0) const {
        const JVal& v = at(k);
        return v.type == NUM ? v.num : (v.type == BOOL ? (v.b ? 1.0 : 0.0) : def);
    }
    bool boolean(const string& k, bool def = false) const {
        const JVal& v = at(k);
        return v.type == BOOL ? v.b : def;
    }
    string s(const string& k, const string& def = "") const {
        const JVal& v = at(k);
        return v.type == STR ? v.str : def;
    }
    vector<double> doubles(const string& k) const {
        vector<double> out;
        const JVal& v = at(k);
        if (v.type == ARR) {
            out.reserve(v.arr.size());
            for (const auto& e : v.arr) out.push_back(e.type == NUM ? e.num : 0.0);
        }
        return out;
    }
};

struct JParser {
    const string& s;
    size_t p = 0;
    explicit JParser(const string& text) : s(text) {}

    [[noreturn]] void fail(const string& why) {
        ostringstream os;
        os << "JSON parse error at " << p << ": " << why;
        throw runtime_error(os.str());
    }
    void ws() {
        while (p < s.size() && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r')) ++p;
    }
    char peek() { ws(); return p < s.size() ? s[p] : '\0'; }
    void expect(char c) {
        ws();
        if (p >= s.size() || s[p] != c) fail(string("expected '") + c + "'");
        ++p;
    }
    JVal parse() {
        JVal v = parseValue();
        ws();
        if (p != s.size()) fail("trailing data");
        return v;
    }
    JVal parseValue() {
        char c = peek();
        if (c == '{') return parseObj();
        if (c == '[') return parseArr();
        if (c == '"') { JVal v; v.type = JVal::STR; v.str = parseStr(); return v; }
        if (c == 't' || c == 'f') return parseBool();
        if (c == 'n') return parseNull();
        return parseNum();
    }
    JVal parseObj() {
        JVal v; v.type = JVal::OBJ;
        expect('{');
        ws();
        if (peek() == '}') { ++p; return v; }
        while (true) {
            ws();
            if (peek() != '"') fail("object key must be string");
            string key = parseStr();
            expect(':');
            JVal val = parseValue();
            v.obj.emplace(key, move(val));
            char c = peek();
            if (c == ',') { ++p; continue; }
            if (c == '}') { ++p; break; }
            fail("expected ',' or '}'");
        }
        return v;
    }
    JVal parseArr() {
        JVal v; v.type = JVal::ARR;
        expect('[');
        ws();
        if (peek() == ']') { ++p; return v; }
        while (true) {
            v.arr.push_back(parseValue());
            char c = peek();
            if (c == ',') { ++p; continue; }
            if (c == ']') { ++p; break; }
            fail("expected ',' or ']'");
        }
        return v;
    }
    string parseStr() {
        expect('"');
        string out;
        while (p < s.size()) {
            char c = s[p++];
            if (c == '"') return out;
            if (c == '\\') {
                if (p >= s.size()) fail("bad escape");
                char e = s[p++];
                switch (e) {
                    case '"': out.push_back('"'); break;
                    case '\\': out.push_back('\\'); break;
                    case '/': out.push_back('/'); break;
                    case 'b': out.push_back('\b'); break;
                    case 'f': out.push_back('\f'); break;
                    case 'n': out.push_back('\n'); break;
                    case 'r': out.push_back('\r'); break;
                    case 't': out.push_back('\t'); break;
                    case 'u': {
                        if (p + 4 > s.size()) fail("bad \\u");
                        unsigned code = (unsigned)stoul(s.substr(p, 4), nullptr, 16);
                        p += 4;
                        if (code >= 0xD800 && code <= 0xDBFF && p + 6 <= s.size() &&
                            s[p] == '\\' && s[p + 1] == 'u') {
                            unsigned lo = (unsigned)stoul(s.substr(p + 2, 4), nullptr, 16);
                            p += 6;
                            code = 0x10000 + ((code - 0xD800) << 10) + (lo - 0xDC00);
                        }
                        if (code < 0x80) out.push_back((char)code);
                        else if (code < 0x800) {
                            out.push_back((char)(0xC0 | (code >> 6)));
                            out.push_back((char)(0x80 | (code & 0x3F)));
                        } else {
                            out.push_back((char)(0xE0 | (code >> 12)));
                            out.push_back((char)(0x80 | ((code >> 6) & 0x3F)));
                            out.push_back((char)(0x80 | (code & 0x3F)));
                        }
                        break;
                    }
                    default: fail("bad escape char");
                }
            } else {
                out.push_back(c);
            }
        }
        fail("unterminated string");
    }
    JVal parseBool() {
        if (s.compare(p, 4, "true") == 0) { p += 4; JVal v; v.type = JVal::BOOL; v.b = true; return v; }
        if (s.compare(p, 5, "false") == 0) { p += 5; JVal v; v.type = JVal::BOOL; v.b = false; return v; }
        fail("bad literal");
    }
    JVal parseNull() {
        if (s.compare(p, 4, "null") == 0) { p += 4; return JVal(); }
        fail("bad literal");
    }
    JVal parseNum() {
        size_t start = p;
        if (p < s.size() && (s[p] == '-' || s[p] == '+')) ++p;
        while (p < s.size() && ((s[p] >= '0' && s[p] <= '9') || s[p] == '.' ||
                                s[p] == 'e' || s[p] == 'E' || s[p] == '+' || s[p] == '-'))
            ++p;
        if (p == start) fail("bad number");
        JVal v;
        v.type = JVal::NUM;
        v.num = stod(s.substr(start, p - start));
        return v;
    }
};

static string jsonEscape(const string& t) {
    string o;
    o.reserve(t.size() + 8);
    for (char c : t) {
        switch (c) {
            case '"': o += "\\\""; break;
            case '\\': o += "\\\\"; break;
            case '\b': o += "\\b"; break;
            case '\f': o += "\\f"; break;
            case '\n': o += "\\n"; break;
            case '\r': o += "\\r"; break;
            case '\t': o += "\\t"; break;
            default:
                if ((unsigned char)c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    o += buf;
                } else o.push_back(c);
        }
    }
    return o;
}

static string dumpJson(const JVal& v, int indent = 0) {
    ostringstream o;
    string pad(indent * 2, ' ');
    string pad1((indent + 1) * 2, ' ');
    switch (v.type) {
        case JVal::NUL: o << "null"; break;
        case JVal::BOOL: o << (v.b ? "true" : "false"); break;
        case JVal::NUM: {
            o << setprecision(17) << v.num;
            break;
        }
        case JVal::STR: o << '"' << jsonEscape(v.str) << '"'; break;
        case JVal::ARR: {
            if (v.arr.empty()) { o << "[]"; break; }
            o << "[\n";
            for (size_t i = 0; i < v.arr.size(); ++i) {
                o << pad1 << dumpJson(v.arr[i], indent + 1);
                if (i + 1 < v.arr.size()) o << ',';
                o << '\n';
            }
            o << pad << ']';
            break;
        }
        case JVal::OBJ: {
            if (v.obj.empty()) { o << "{}"; break; }
            o << "{\n";
            size_t i = 0;
            for (const auto& kv : v.obj) {
                o << pad1 << '"' << jsonEscape(kv.first) << "\": " << dumpJson(kv.second, indent + 1);
                if (++i < v.obj.size()) o << ',';
                o << '\n';
            }
            o << pad << '}';
            break;
        }
    }
    return o.str();
}

static JVal jnum(double x) { JVal v; v.type = JVal::NUM; v.num = x; return v; }
static JVal jbool(bool x) { JVal v; v.type = JVal::BOOL; v.b = x; return v; }
static JVal jstr(const string& x) { JVal v; v.type = JVal::STR; v.str = x; return v; }
static JVal jarr(vector<JVal> xs) { JVal v; v.type = JVal::ARR; v.arr = move(xs); return v; }
static JVal jobj(initializer_list<pair<string, JVal>> kvs) {
    JVal v; v.type = JVal::OBJ;
    for (auto& kv : kvs) v.obj.emplace(kv.first, move(kv.second));
    return v;
}
static JVal doublesArray(const vector<double>& x) {
    vector<JVal> a;
    a.reserve(x.size());
    for (double v : x) a.push_back(jnum(v));
    return jarr(move(a));
}

// ---------------------------------------------------------------------------
// Spherical finite-volume grid
// ---------------------------------------------------------------------------

struct Grid {
    int N;
    double dr;
    vector<double> rf;   // face radii r_j = j/N, j = 0..N
    vector<double> w;    // shell volume weights w_i = r_{i+1}^3 - r_i^3
    vector<double> Llo, Ldi, Lup;  // dx/dt = L x + fI * I
    vector<double> fI;
    double surfCoefI;    // x_s = x_{N-1} + surfCoefI * I  (dr/2 * 2/3 = 1/(3N))

    explicit Grid(int n) : N(n), dr(1.0 / n), rf(n + 1), w(n),
                            Llo(n, 0), Ldi(n, 0), Lup(n, 0), fI(n, 0),
                            surfCoefI(1.0 / (3.0 * n)) {
        for (int j = 0; j <= N; ++j) rf[j] = (double)j / N;
        for (int i = 0; i < N; ++i) w[i] = rf[i + 1] * rf[i + 1] * rf[i + 1]
                                            - rf[i] * rf[i] * rf[i];
        for (int i = 0; i < N; ++i) {
            // Outer face of cell i is face i+1.
            if (i + 1 < N) {
                // Interior face i+1 between cells i and i+1: g = (x[i+1]-x[i])/dr
                double coef = 1.5 / w[i] * rf[i + 1] * rf[i + 1] / dr;
                Ldi[i] -= coef;
                Lup[i] += coef;
            } else {
                // Outer boundary flux g_N = 2 I/3 -> forcing I / w[i]
                fI[i] = 1.0 / w[i];
            }
            // Inner face of cell i is face i.
            if (i > 0) {
                // Interior face i between cells i-1 and i: g = (x[i]-x[i-1])/dr
                double coef = 1.5 / w[i] * rf[i] * rf[i] / dr;
                Ldi[i] -= coef;
                Llo[i] += coef;
            }
            // i == 0: inner face at r=0 has r^2 g -> 0 by regularity.
        }
    }

    double soc(const vector<double>& x) const {
        double s = 0.0;
        for (int i = 0; i < N; ++i) s += w[i] * x[i];
        return s;
    }
    double surface(const vector<double>& x, double I) const {
        return x[N - 1] + surfCoefI * I;
    }

    static vector<double> thomas(const vector<double>& a, const vector<double>& b,
                                 const vector<double>& c, const vector<double>& d) {
        int n = (int)d.size();
        vector<double> cp(n), dp(n), x(n);
        cp[0] = c[0] / b[0];
        dp[0] = d[0] / b[0];
        for (int i = 1; i < n; ++i) {
            double m = b[i] - a[i] * cp[i - 1];
            cp[i] = (i < n - 1 ? c[i] / m : 0.0);
            dp[i] = (d[i] - a[i] * dp[i - 1]) / m;
        }
        x[n - 1] = dp[n - 1];
        for (int i = n - 2; i >= 0; --i) x[i] = dp[i] - cp[i] * x[i + 1];
        return x;
    }

    // Backward Euler step with prescribed constant current (Neumann flux).
    vector<double> stepConst(const vector<double>& x, double I, double dt) const {
        vector<double> a(N), b(N), c(N), d(N);
        for (int i = 0; i < N; ++i) {
            a[i] = -dt * Llo[i];
            b[i] = 1.0 - dt * Ldi[i];
            c[i] = -dt * Lup[i];
            d[i] = x[i] + dt * fI[i] * I;
        }
        return thomas(a, b, c, d);
    }

    // Backward Euler step that pins the extrapolated surface to xsTarget by
    // solving the scalar control current I. Returns new field and I.
    pair<vector<double>, double> stepHold(const vector<double>& x, double dt,
                                          double xsTarget) const {
        vector<double> a(N), b(N), c(N);
        for (int i = 0; i < N; ++i) {
            a[i] = -dt * Llo[i];
            b[i] = 1.0 - dt * Ldi[i];
            c[i] = -dt * Lup[i];
        }
        vector<double> mx = thomas(a, b, c, x);          // M^-1 x
        vector<double> mf = thomas(a, b, c, fI);         // M^-1 f
        double k = dt * mf[N - 1] + surfCoefI;
        double I = (xsTarget - mx[N - 1]) / k;
        vector<double> xn(N);
        for (int i = 0; i < N; ++i) xn[i] = mx[i] + dt * I * mf[i];
        return {move(xn), I};
    }

    // Conservative projection of a piecewise-constant M-shell profile onto an
    // Ndst-shell grid (volume-weighted overlap; SOC is preserved).
    static vector<double> resample(const vector<double>& src, int M, int Ndst) {
        if (M == Ndst) return src;
        vector<double> out(Ndst, 0.0);
        for (int j = 0; j < Ndst; ++j) {
            double a = (double)j / Ndst, b = (double)(j + 1) / Ndst;
            double W = (b * b * b - a * a * a) / 3.0;
            double acc = 0.0;
            for (int i = 0; i < M; ++i) {
                double ri = (double)i / M, rj = (double)(i + 1) / M;
                double lo = max(a, ri), hi = min(b, rj);
                if (hi > lo) {
                    double wov = (hi * hi * hi - lo * lo * lo) / 3.0;
                    acc += wov * src[i];
                }
            }
            out[j] = acc / W;
        }
        return out;
    }
};

// ---------------------------------------------------------------------------
// Segment simulation with boundary-window rejection
// ---------------------------------------------------------------------------

struct SegmentResult {
    bool computed = false;
    bool accepted = false;
    string reason;
    vector<double> x;
    double socBefore = 0, socAfter = 0, charge = 0, balanceErr = 0;
    double surfaceMin = 0, surfaceMax = 0, surfaceEnd = 0;
    double crossTime = -1;  // first time a bound is crossed (hours), -1 if none
    vector<array<double, 3>> trace;  // [t, soc, surface]
};

static SegmentResult runSegment(const Grid& g, const vector<double>& x0,
                                double I, double tau, double lo, double hi,
                                double dtMax = 2.0e-4) {
    SegmentResult r;
    r.computed = true;
    r.socBefore = g.soc(x0);
    r.charge = I * tau;
    if (!(tau > 0.0) || !isfinite(tau) || !isfinite(I)) {
        r.reason = "bad_parameters";
        return r;
    }
    int n = max(1, (int)ceil(tau / dtMax));
    double h = tau / n;
    vector<double> x = x0;
    double t = 0.0;
    double xs = g.surface(x, I);
    r.surfaceMin = r.surfaceMax = xs;
    int stride = max(1, n / 140);
    r.trace.push_back({0.0, r.socBefore, xs});
    for (int k = 0; k < n; ++k) {
        double xsb = g.surface(x, I);
        x = g.stepConst(x, I, h);
        t += h;
        double xsa = g.surface(x, I);
        r.surfaceMin = min(r.surfaceMin, xsa);
        r.surfaceMax = max(r.surfaceMax, xsa);
        if (r.crossTime < 0.0 && xsa != xsb) {
            if ((xsb < lo && xsa >= lo) || (xsb >= lo && xsa < lo) ||
                (xsb <= hi && xsa > hi) || (xsb > hi && xsa <= hi)) {
                double bound = ((xsb - lo) * (xsa - lo) < 0) ? lo : hi;
                double frac = (bound - xsb) / (xsa - xsb);
                r.crossTime = t - h + max(0.0, min(1.0, frac)) * h;
            }
        }
        if ((k % stride == 0) || k == n - 1)
            r.trace.push_back({t, g.soc(x), xsa});
    }
    r.x = move(x);
    r.socAfter = g.soc(r.x);
    r.surfaceEnd = g.surface(r.x, I);
    r.balanceErr = fabs(r.socAfter - r.socBefore - r.charge);
    const double eps = 1e-10;
    r.accepted = (r.surfaceMin >= lo - eps) && (r.surfaceMax <= hi + eps);
    if (!r.accepted) {
        r.reason = (r.surfaceMax > hi + eps) ? "surface_above_upper"
                                             : "surface_below_lower";
    }
    return r;
}

// ---------------------------------------------------------------------------
// Fastest-charge trial plan: Imax until surface hits upper bound, then hold
// ---------------------------------------------------------------------------

struct PlanResult {
    bool computed = false;
    string error;
    double total = 0;
    double switchTime = -1;   // -1 if target reached during constant-current phase
    double finalI = 0;
    double socEnd = 0;
    double socAtSwitch = 0;
    bool hadHold = false;
    vector<array<double, 5>> traj;  // [t, soc, surface, I, phase(0=CC,1=hold)]
};

static PlanResult runPlan(const Grid& g, const vector<double>& x0,
                          double Imax, double target, double lo, double hi,
                          double dt = 2.0e-4) {
    PlanResult r;
    r.computed = true;
    if (!(Imax > 0.0) || !(target > 0.0) || target > 1.0 || hi <= lo) {
        r.error = "bad_parameters";
        return r;
    }
    vector<double> x = x0;
    double t = 0.0;
    double soc0 = g.soc(x);
    if (soc0 >= target - 1e-12) {
        r.total = 0.0;
        r.switchTime = -1;
        r.finalI = 0.0;
        r.socEnd = soc0;
        r.traj.push_back({0.0, soc0, g.surface(x, Imax), 0.0, 0.0});
        return r;
    }

    auto record = [&](double tt, double soc, double xs, double I, int ph) {
        r.traj.push_back({tt, soc, xs, I, (double)ph});
    };
    record(0.0, soc0, g.surface(x, Imax), Imax, 0);

    // ---- Phase A: constant maximum current ----------------------------------
    double xsNow = g.surface(x, Imax);
    if (xsNow >= hi - 1e-12) {
        // Already at the surface limit: go directly to hold.
        r.switchTime = 0.0;
        r.socAtSwitch = soc0;
        r.hadHold = true;
    } else {
        bool reached = false;
        int maxSteps = 500000;  // safety (~100 h at dt)
        int stride = max(1, (int)lround(0.005 / dt));  // sample every 0.005 h
        for (int k = 0; k < maxSteps; ++k) {
            vector<double> xn = g.stepConst(x, Imax, dt);
            double tn = t + dt;
            double socN = g.soc(xn);
            double xsN = g.surface(xn, Imax);

            if (socN >= target) {
                // Target reached inside the CC phase: refine SOC crossing.
                vector<double> xLo = x;
                double tLo = t, tHi = tn;
                auto socAt = [&](double dur) { return g.soc(g.stepConst(xLo, Imax, dur)); };
                for (int it = 0; it < 44; ++it) {
                    double mid = 0.5 * (tLo + tHi);
                    if (socAt(mid - t) < target) tLo = mid;
                    else tHi = mid;
                }
                double tc = 0.5 * (tLo + tHi);
                x = g.stepConst(xLo, Imax, tc - t);
                t = tc;
                r.total = t;
                r.switchTime = -1;
                r.finalI = Imax;
                r.socEnd = g.soc(x);
                record(t, r.socEnd, g.surface(x, Imax), Imax, 0);
                reached = true;
                break;
            }
            if (xsN >= hi) {
                // Surface limit crossed within this step: refine switch time.
                vector<double> xLo = x;
                double tLo = t, tHi = tn;
                auto xsAt = [&](double dur) {
                    return g.surface(g.stepConst(xLo, Imax, dur), Imax);
                };
                for (int it = 0; it < 44; ++it) {
                    double mid = 0.5 * (tLo + tHi);
                    if (xsAt(mid - t) < hi) tLo = mid;
                    else tHi = mid;
                }
                double tsw = 0.5 * (tLo + tHi);
                x = g.stepConst(xLo, Imax, tsw - t);
                t = tsw;
                r.switchTime = t;
                r.socAtSwitch = g.soc(x);
                r.hadHold = true;
                record(t, r.socAtSwitch, hi, Imax, 0);
                reached = true;
                break;
            }
            x = move(xn);
            t = tn;
            if (k % stride == 0) record(t, socN, xsN, Imax, 0);
        }
        if (!reached) { r.error = "phase_a_iteration_limit"; return r; }
        if (!r.hadHold) {
            // Target was reached during CC phase.
            r.total = t;
            r.socEnd = g.soc(x);
            return r;
        }
    }

    // ---- Phase B: hold surface at hi, reduce current ------------------------
    double Ihold = Imax;
    bool done = false;
    int stride = max(1, (int)lround(0.005 / dt));
    for (int k = 0; k < 500000; ++k) {
        if (g.soc(x) >= target - 1e-12) {
            r.total = t;
            r.finalI = Ihold;
            r.socEnd = g.soc(x);
            done = true;
            break;
        }
        vector<double> xPrev = x;
        double tPrev = t;
        auto [xn, Ih] = g.stepHold(x, dt, hi);
        x = move(xn);
        t += dt;
        Ihold = Ih;
        if (k % stride == 0) record(t, g.soc(x), hi, Ih, 1);
        if (g.soc(x) >= target) {
            // Refine the SOC = target crossing inside the last hold step.
            double fLo = 0.0, fHi = dt;
            auto socAt = [&](double dur) {
                return g.soc(g.stepHold(xPrev, dur, hi).first);
            };
            for (int it = 0; it < 44; ++it) {
                double mid = 0.5 * (fLo + fHi);
                if (socAt(mid) < target) fLo = mid;
                else fHi = mid;
            }
            double f = 0.5 * (fLo + fHi);
            auto [xf, If] = g.stepHold(xPrev, f, hi);
            x = move(xf);
            t = tPrev + f;
            Ihold = If;
            r.total = t;
            r.finalI = Ihold;
            r.socEnd = g.soc(x);
            record(t, r.socEnd, hi, Ihold, 1);
            done = true;
            break;
        }
    }
    if (!done) { r.error = "phase_b_iteration_limit"; return r; }
    return r;
}

// ---------------------------------------------------------------------------
// Request dispatch
// ---------------------------------------------------------------------------

static JVal handleRequest(const JVal& req) {
    string cmd = req.s("cmd", "");
    int N = (int)req.d("N", 80);
    if (N < 8 || N > 400) return jobj({{"ok", jbool(false)}, {"error", jstr("N out of range [8,400]")}});
    Grid g(N);
    double lo = req.d("lower", 0.02);
    double hi = req.d("upper", 0.9);

    if (cmd == "reset") {
        double x0 = req.d("x0", 0.1);
        if (!isfinite(x0) || x0 < 0 || x0 > 1)
            return jobj({{"ok", jbool(false)}, {"error", jstr("x0 must be in [0,1]")}});
        vector<double> prof(N, x0);
        return jobj({
            {"ok", jbool(true)}, {"cmd", jstr("reset")}, {"N", jnum(N)},
            {"x0", jnum(x0)}, {"soc", jnum(g.soc(prof))},
            {"surface", jnum(x0)}, {"profile", doublesArray(prof)}
        });
    }

    if (cmd == "segment") {
        double I = req.d("I", 0.0);
        double tau = req.d("tau", 0.0);
        vector<double> x0;
        if (req.is("profile") && req.at("profile").type == JVal::ARR) {
            x0 = req.doubles("profile");
            if ((int)x0.size() != N) x0 = Grid::resample(x0, (int)x0.size(), N);
        } else {
            x0.assign(N, req.d("x0", 0.1));
        }
        SegmentResult sr = runSegment(g, x0, I, tau, lo, hi);
        if (!sr.computed || sr.reason == "bad_parameters")
            return jobj({{"ok", jbool(false)}, {"cmd", jstr("segment")},
                         {"error", jstr("invalid I/tau")}});
        vector<JVal> trace;
        for (auto& q : sr.trace) {
            trace.push_back(jarr({jnum(q[0]), jnum(q[1]), jnum(q[2])}));
        }
        return jobj({
            {"ok", jbool(true)}, {"cmd", jstr("segment")}, {"N", jnum(N)},
            {"accepted", jbool(sr.accepted)}, {"reason", jstr(sr.reason)},
            {"I", jnum(I)}, {"tau", jnum(tau)},
            {"socBefore", jnum(sr.socBefore)}, {"socAfter", jnum(sr.socAfter)},
            {"charge", jnum(sr.charge)}, {"balanceErr", jnum(sr.balanceErr)},
            {"surfaceMin", jnum(sr.surfaceMin)}, {"surfaceMax", jnum(sr.surfaceMax)},
            {"surfaceEnd", jnum(sr.surfaceEnd)}, {"crossTime",
             sr.crossTime < 0 ? JVal() : jnum(sr.crossTime)},
            {"trace", jarr(move(trace))}, {"profile", doublesArray(sr.x)}
        });
    }

    if (cmd == "plan") {
        double Imax = req.d("Imax", req.d("imax", 2.0));
        double target = req.d("target", 0.8);
        vector<double> x0;
        if (req.is("profile") && req.at("profile").type == JVal::ARR) {
            x0 = req.doubles("profile");
            if ((int)x0.size() != N) x0 = Grid::resample(x0, (int)x0.size(), N);
        } else {
            x0.assign(N, req.d("x0", 0.1));
        }
        PlanResult pr = runPlan(g, x0, Imax, target, lo, hi);
        if (!pr.computed || !pr.error.empty())
            return jobj({{"ok", jbool(false)}, {"cmd", jstr("plan")},
                         {"error", jstr(pr.error.empty() ? "plan failed" : pr.error)}});
        vector<JVal> traj;
        for (auto& q : pr.traj) {
            traj.push_back(jarr({jnum(q[0]), jnum(q[1]), jnum(q[2]), jnum(q[3]), jnum(q[4])}));
        }
        return jobj({
            {"ok", jbool(true)}, {"cmd", jstr("plan")}, {"N", jnum(N)},
            {"total", jnum(pr.total)}, {"switchTime",
             pr.switchTime < 0 ? JVal() : jnum(pr.switchTime)},
            {"finalI", jnum(pr.finalI)}, {"socEnd", jnum(pr.socEnd)},
            {"socAtSwitch", jnum(pr.socAtSwitch)}, {"hadHold", jbool(pr.hadHold)},
            {"Imax", jnum(Imax)}, {"target", jnum(target)},
            {"traj", jarr(move(traj))}
        });
    }

    return jobj({{"ok", jbool(false)}, {"error", jstr("unknown cmd: " + cmd)}});
}

// ---------------------------------------------------------------------------
// Self-test against the task's published reference values
// ---------------------------------------------------------------------------

struct Check { string name; double got, expected, tol; };

static int runSelfTest() {
    cout << "fast-charge solver self-test (reference scenarios)\n";
    int failures = 0;
    for (int N : {40, 80}) {
        Grid g(N);
        cout << "\n[shells N=" << N << "]\n";

        // Scenario 1: reset uniform 0.1, Imax=2, target 0.8
        {
            vector<double> x(N, 0.1);
            PlanResult p = runPlan(g, x, 2.0, 0.8, 0.02, 0.9);
            cout << "  reset x0=0.1 plan : total=" << fixed << setprecision(4) << p.total
                 << " h  switch=" << (p.switchTime < 0 ? -1 : p.switchTime)
                 << " h  Ifinal=" << p.finalI << " C  soc=" << p.socEnd << "\n";
            vector<Check> checks = {
                {"total", p.total, 0.446, 0.002},
                {"switch", p.switchTime, 0.271, 0.002},
                {"Ifinal", p.finalI, 0.50, 0.01},
            };
            for (auto& c : checks) {
                bool ok = fabs(c.got - c.expected) <= c.tol;
                if (!ok) ++failures;
                cout << "    " << (ok ? "PASS" : "FAIL") << " " << c.name
                     << " got=" << setprecision(5) << c.got
                     << " expected~" << c.expected << " +-" << c.tol << "\n";
            }
        }
        // Scenario 2: reset uniform 0.4
        {
            vector<double> x(N, 0.4);
            PlanResult p = runPlan(g, x, 2.0, 0.8, 0.02, 0.9);
            cout << "  reset x0=0.4 plan : total=" << setprecision(4) << p.total
                 << " h  switch=" << p.switchTime << "  Ifinal=" << p.finalI << "\n";
            bool ok = fabs(p.total - 0.282) <= 0.002;
            if (!ok) ++failures;
            cout << "    " << (ok ? "PASS" : "FAIL") << " total got=" << setprecision(5)
                 << p.total << " expected~0.282 +-0.002\n";
        }
        // Scenario 3: reset 0.1, segment 2C*0.15h accepted, then plan
        {
            vector<double> x(N, 0.1);
            SegmentResult s = runSegment(g, x, 2.0, 0.15, 0.02, 0.9);
            PlanResult p = runPlan(g, s.x, 2.0, 0.8, 0.02, 0.9);
            cout << "  precharge 2C*0.15 : accepted=" << (s.accepted ? "yes" : "no")
                 << " smax=" << setprecision(4) << s.surfaceMax
                 << " balanceErr=" << scientific << s.balanceErr << fixed << "\n";
            cout << "  plan after        : total=" << setprecision(4) << p.total
                 << " h (expect ~0.296)\n";
            bool ok = s.accepted && fabs(p.total - 0.296) <= 0.002 && s.balanceErr <= 1e-9;
            if (!ok) ++failures;
            cout << "    " << (ok ? "PASS" : "FAIL") << " total got=" << setprecision(5)
                 << p.total << " expected~0.296 +-0.002; charge balance <=1e-9\n";
        }
        // Scenario 4: 3C*0.2h from reset 0.1 must be rejected
        {
            vector<double> x(N, 0.1);
            SegmentResult s = runSegment(g, x, 3.0, 0.2, 0.02, 0.9);
            cout << "  3C*0.2 segment    : accepted=" << (s.accepted ? "yes" : "NO")
                 << " smax=" << setprecision(4) << s.surfaceMax
                 << " crossTime=" << (s.crossTime < 0 ? -1 : s.crossTime) << " h\n";
            bool ok = !s.accepted && s.surfaceMax > 0.9;
            if (!ok) ++failures;
            cout << "    " << (ok ? "PASS" : "FAIL") << " rejection (surface exceeds 0.9)\n";
        }
    }
    cout << "\n" << (failures == 0 ? "ALL SELF-TEST CHECKS PASSED"
                                    : "SELF-TEST FAILURES: " + to_string(failures))
         << "\n";
    return failures == 0 ? 0 : 1;
}

int main(int argc, char** argv) {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    try {
        for (int i = 1; i < argc; ++i) {
            if (string(argv[i]) == "--selftest") return runSelfTest();
            if (string(argv[i]) == "--help" || string(argv[i]) == "-h") {
                cout << "fast-charge solver core\n"
                        "usage: solver [--selftest]   (JSON request on stdin -> JSON on stdout)\n";
                return 0;
            }
        }
        string reqText((istreambuf_iterator<char>(cin)), istreambuf_iterator<char>());
        if (reqText.empty()) {
            cerr << "no JSON request on stdin; use --selftest or supply a request\n";
            return 2;
        }
        JParser parser(reqText);
        JVal req = parser.parse();
        JVal resp = handleRequest(req);
        cout << dumpJson(resp) << "\n";
        return resp.at("ok").type == JVal::BOOL && resp.at("ok").b ? 0 : 0;
    } catch (exception& e) {
        JVal err = jobj({{"ok", jbool(false)}, {"error", jstr(e.what())}});
        cout << dumpJson(err) << "\n";
        return 1;
    }
}
