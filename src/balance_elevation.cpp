/**
 * @file balance_elevation.cpp
 * @brief 场地平场“土方零填挖平衡标高”解析加速自动试算引擎实现
 *
 * 算法严谨性与极致性能保障：
 *   1. 【任意凸/凹 ROI 精确裁剪】：
 *      - 先对 ROI 多边形执行去重与 CCW 规范化，并通过安全耳切法剖分为一组互不重叠的凸子三角形；
 *      - 对三角网内的每个活跃三角形：若 3 顶点全在 ROI 内且未与 ROI 边界交叉（覆盖约 95% 内部面片），
 *        零裁剪直接入表；对跨越 ROI 边界的边缘三角形，采用栈上零堆分配 Sutherland-Hodgman 算法与
 *        相交 ROI 子三角形精确求交，并用 `ExactPredicates::InterpolateZOnTriangle` 精确还原角点高程。
 *   2. 【$O(1)$ 解析三棱柱积分与精确一阶导数】：
 *      - 对每个预排序微元三角形 $(A, z_0 \le z_1 \le z_2)$，直接以三次多项式闭式公式计算任意设计标高 $H$
 *        对应的挖方量、填方量、挖方面积与填方面积，并利用严格数学恒等式
 *        $V_{\text{fill}} - V_{\text{cut}} = A \cdot (H - \bar{z})$ 杜绝相减精度损失；
 *      - 利用精确导数 $F'(H) = A_{\text{fill}}(H) + k_s \cdot A_{\text{cut}}(H) > 0$ 驱动带区间保护的
 *        牛顿-二分混合求根器，在保证 100% 绝对收敛的前提下获得二次收敛极速。
 */

#include "geo_kernel/balance_elevation.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <limits>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/exact_predicates.hpp"

namespace geo_kernel {
namespace {

/**
 * @brief Kahan 补偿高精度浮点数累加器
 */
struct KahanSum {
    double sum = 0.0;
    double comp = 0.0;

    void Add(double v) noexcept {
        const double y = v - comp;
        const double t = sum + y;
        comp = (t - sum) - y;
        sum = t;
    }
};

struct Pt2 {
    double x = 0.0;
    double y = 0.0;
};

/**
 * @brief 栈上固定容量凸多边形缓冲区（零堆内存分配，用于高速 Sutherland-Hodgman 裁剪）
 */
struct StackPoly2D {
    std::array<Pt2, 16> pts{};
    size_t count = 0;

    void Clear() noexcept { count = 0; }

    void Push(double x, double y) noexcept {
        if (count > 0) {
            const double dx = pts[count - 1].x - x;
            const double dy = pts[count - 1].y - y;
            if (dx * dx + dy * dy <= 1e-16) {
                return;
            }
        }
        if (count < pts.size()) {
            pts[count++] = {x, y};
        }
    }

    void Finalize() noexcept {
        if (count >= 2) {
            const double dx = pts[0].x - pts[count - 1].x;
            const double dy = pts[0].y - pts[count - 1].y;
            if (dx * dx + dy * dy <= 1e-16) {
                --count;
            }
        }
    }
};

/**
 * @brief 预排序紧凑微元三角形（用于 $O(1)$ 解析三棱柱体积与导数求值）
 */
struct FlatPrismTriangle {
    double area = 0.0;  ///< 平面投影面积（平方米）
    double z0 = 0.0;    ///< 最低顶点局部高程
    double z1 = 0.0;    ///< 中间顶点局部高程
    double z2 = 0.0;    ///< 最高顶点局部高程
};

struct RoiSubTriangle {
    Pt2 p0{};
    Pt2 p1{};
    Pt2 p2{};
    double min_x = 0.0;
    double max_x = 0.0;
    double min_y = 0.0;
    double max_y = 0.0;
};

struct VolumeEvalState {
    double cut_vol = 0.0;
    double fill_vol = 0.0;
    double cut_area = 0.0;
    double fill_area = 0.0;
    double zero_area = 0.0;
};

inline double SignedArea2D(const std::vector<Pt2>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) return 0.0;
    double s = 0.0;
    for (size_t i = 0; i < n; ++i) {
        const Pt2& a = poly[i];
        const Pt2& b = poly[(i + 1) % n];
        s += a.x * b.y - b.x * a.y;
    }
    return 0.5 * s;
}

inline double TriArea2D(const Pt2& a, const Pt2& b, const Pt2& c) noexcept {
    return 0.5 * std::abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y));
}

bool PointInPoly2D(double px, double py, const std::vector<Pt2>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) return true;
    bool inside = false;
    for (size_t i = 0, j = n - 1; i < n; j = i++) {
        const bool cross =
            ((poly[i].y > py) != (poly[j].y > py)) &&
            (px < (poly[j].x - poly[i].x) * (py - poly[i].y) / ((poly[j].y - poly[i].y) + 1e-30) + poly[i].x);
        if (cross) inside = !inside;
    }
    return inside;
}

bool SegmentsIntersect2D(const Pt2& a, const Pt2& b, const Pt2& c, const Pt2& d) noexcept {
    if ((std::max)(a.x, b.x) < (std::min)(c.x, d.x) - 1e-9 ||
        (std::max)(c.x, d.x) < (std::min)(a.x, b.x) - 1e-9 ||
        (std::max)(a.y, b.y) < (std::min)(c.y, d.y) - 1e-9 ||
        (std::max)(c.y, d.y) < (std::min)(a.y, b.y) - 1e-9) {
        return false;
    }
    const double o1 = ExactPredicates::Orient2D(a.x, a.y, b.x, b.y, c.x, c.y);
    const double o2 = ExactPredicates::Orient2D(a.x, a.y, b.x, b.y, d.x, d.y);
    const double o3 = ExactPredicates::Orient2D(c.x, c.y, d.x, d.y, a.x, a.y);
    const double o4 = ExactPredicates::Orient2D(c.x, c.y, d.x, d.y, b.x, b.y);
    return (o1 * o2 <= 0.0) && (o3 * o4 <= 0.0);
}

/**
 * @brief 清洗并规范化 ROI 多边形为逆时针 CCW
 */
OperationResult NormalizeRoiPolygonCCW(
    const std::vector<Vec3d>& raw_roi,
    std::vector<Pt2>& out_ccw) {
    out_ccw.clear();
    if (raw_roi.empty()) {
        return OperationResult::Ok();
    }
    if (raw_roi.size() < 3) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "场地范围线 (ROI) 至少需要 3 个顶点");
    }

    out_ccw.reserve(raw_roi.size());
    for (const Vec3d& p : raw_roi) {
        if (!std::isfinite(p.x) || !std::isfinite(p.y)) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "场地范围线 (ROI) 包含非法非有限坐标 (NaN/Inf)");
        }
        if (!out_ccw.empty()) {
            const double dx = out_ccw.back().x - p.x;
            const double dy = out_ccw.back().y - p.y;
            if (dx * dx + dy * dy <= 1e-8) continue;
        }
        out_ccw.push_back({p.x, p.y});
    }
    while (out_ccw.size() >= 2) {
        const double dx = out_ccw.front().x - out_ccw.back().x;
        const double dy = out_ccw.front().y - out_ccw.back().y;
        if (dx * dx + dy * dy <= 1e-8) out_ccw.pop_back();
        else break;
    }

    if (out_ccw.size() < 3) {
        return OperationResult::Fail(
            StatusCode::kTopologyDegeneracy,
            "场地范围线 (ROI) 去重后有效顶点数不足 3 个");
    }

    const double area = SignedArea2D(out_ccw);
    if (std::abs(area) <= 1e-4) {
        return OperationResult::Fail(
            StatusCode::kTopologyDegeneracy,
            "场地范围线 (ROI) 投影面积接近 0，无法试算平衡标高");
    }
    if (area < 0.0) {
        std::reverse(out_ccw.begin(), out_ccw.end());
    }
    return OperationResult::Ok();
}

/**
 * @brief 零越界耳切法将任意凸/凹简单 ROI 多边形剖分为互不重叠的逆时针 CCW 凸子三角形
 */
void TriangulateRoiPolygon(
    const std::vector<Pt2>& ccw_roi,
    std::vector<RoiSubTriangle>& out_sub_tris) {
    out_sub_tris.clear();
    if (ccw_roi.size() < 3) return;

    std::vector<size_t> work(ccw_roi.size());
    for (size_t i = 0; i < ccw_roi.size(); ++i) work[i] = i;

    auto emit_sub = [&](const Pt2& a, const Pt2& b, const Pt2& c) {
        if (TriArea2D(a, b, c) <= 1e-10) return;
        RoiSubTriangle st{};
        if (ExactPredicates::Orient2D(a.x, a.y, b.x, b.y, c.x, c.y) >= 0.0) {
            st.p0 = a; st.p1 = b; st.p2 = c;
        } else {
            st.p0 = a; st.p1 = c; st.p2 = b;
        }
        st.min_x = (std::min)({st.p0.x, st.p1.x, st.p2.x});
        st.max_x = (std::max)({st.p0.x, st.p1.x, st.p2.x});
        st.min_y = (std::min)({st.p0.y, st.p1.y, st.p2.y});
        st.max_y = (std::max)({st.p0.y, st.p1.y, st.p2.y});
        out_sub_tris.push_back(st);
    };

    auto is_ear = [&](size_t prev_k, size_t curr_k, size_t next_k) -> bool {
        const Pt2& a = ccw_roi[work[prev_k]];
        const Pt2& b = ccw_roi[work[curr_k]];
        const Pt2& c = ccw_roi[work[next_k]];
        if (ExactPredicates::Orient2D(a.x, a.y, b.x, b.y, c.x, c.y) <= 1e-12) {
            return false;
        }
        const Vec3d va{a.x, a.y, 0.0};
        const Vec3d vb{b.x, b.y, 0.0};
        const Vec3d vc{c.x, c.y, 0.0};
        for (size_t k = 0; k < work.size(); ++k) {
            if (k == prev_k || k == curr_k || k == next_k) continue;
            const Pt2& p = ccw_roi[work[k]];
            if (ExactPredicates::PointInTriangle2D(va, vb, vc, {p.x, p.y, 0.0}) > 0) {
                return false;
            }
        }
        return true;
    };

    size_t guard = work.size() * work.size() + 16;
    while (work.size() > 3 && guard-- > 0) {
        const size_t n = work.size();
        bool found = false;
        for (size_t i = 0; i < n; ++i) {
            const size_t p_idx = (i + n - 1) % n;
            const size_t n_idx = (i + 1) % n;
            if (is_ear(p_idx, i, n_idx)) {
                emit_sub(ccw_roi[work[p_idx]], ccw_roi[work[i]], ccw_roi[work[n_idx]]);
                work.erase(work.begin() + static_cast<std::ptrdiff_t>(i));
                found = true;
                break;
            }
        }
        if (!found) {
            size_t fallback = n;
            double min_ori = (std::numeric_limits<double>::max)();
            for (size_t i = 0; i < n; ++i) {
                const Pt2& a = ccw_roi[work[(i + n - 1) % n]];
                const Pt2& b = ccw_roi[work[i]];
                const Pt2& c = ccw_roi[work[(i + 1) % n]];
                const double ori = ExactPredicates::Orient2D(a.x, a.y, b.x, b.y, c.x, c.y);
                if (ori > 1e-12 && ori < min_ori) {
                    min_ori = ori;
                    fallback = i;
                }
            }
            if (fallback < n) {
                emit_sub(
                    ccw_roi[work[(fallback + n - 1) % n]],
                    ccw_roi[work[fallback]],
                    ccw_roi[work[(fallback + 1) % n]]);
                work.erase(work.begin() + static_cast<std::ptrdiff_t>(fallback));
            } else {
                break;
            }
        }
    }
    if (work.size() == 3) {
        emit_sub(ccw_roi[work[0]], ccw_roi[work[1]], ccw_roi[work[2]]);
    }
}

void ClipPolyByEdgeLeft(
    const StackPoly2D& in_poly,
    const Pt2& ea,
    const Pt2& eb,
    StackPoly2D& out_poly) noexcept {
    out_poly.Clear();
    if (in_poly.count < 3) return;

    Pt2 prev = in_poly.pts[in_poly.count - 1];
    double prev_side = ExactPredicates::Orient2D(ea.x, ea.y, eb.x, eb.y, prev.x, prev.y);

    for (size_t i = 0; i < in_poly.count; ++i) {
        const Pt2 curr = in_poly.pts[i];
        const double curr_side = ExactPredicates::Orient2D(ea.x, ea.y, eb.x, eb.y, curr.x, curr.y);

        if (curr_side >= 0.0) {
            if (prev_side < 0.0) {
                const double denom = prev_side - curr_side;
                const double t = (std::abs(denom) > 1e-24) ? (prev_side / denom) : 0.5;
                out_poly.Push(prev.x + t * (curr.x - prev.x), prev.y + t * (curr.y - prev.y));
            }
            out_poly.Push(curr.x, curr.y);
        } else if (prev_side >= 0.0) {
            const double denom = prev_side - curr_side;
            const double t = (std::abs(denom) > 1e-24) ? (prev_side / denom) : 0.5;
            out_poly.Push(prev.x + t * (curr.x - prev.x), prev.y + t * (curr.y - prev.y));
        }

        prev = curr;
        prev_side = curr_side;
    }
    out_poly.Finalize();
}

/**
 * @brief 将三个高程升序排序并追加一个有效微元三棱柱底面三角形
 */
inline void PushSortedPrismTriangle(
    double area,
    double za,
    double zb,
    double zc,
    std::vector<FlatPrismTriangle>& out_prisms) {
    if (area <= 1e-12) return;
    if (za > zb) std::swap(za, zb);
    if (zb > zc) std::swap(zb, zc);
    if (za > zb) std::swap(za, zb);
    out_prisms.push_back({area, za, zb, zc});
}

/**
 * @brief 对整个预排序微元三角形表以 $O(1)$/三角形解析闭式公式精确计算标高 H 下的挖填量与面积
 */
VolumeEvalState EvaluateAllPrismsAtElevation(
    const std::vector<FlatPrismTriangle>& prisms,
    double h,
    size_t num_threads) {
    const size_t n = prisms.size();

    auto eval_range = [&](size_t begin_i, size_t end_i) -> VolumeEvalState {
        KahanSum cut_v, fill_v, cut_a, fill_a, zero_a;
        constexpr double kFlatEps = 1e-12;

        for (size_t i = begin_i; i < end_i; ++i) {
            const FlatPrismTriangle& tri = prisms[i];
            const double A = tri.area;
            const double z0 = tri.z0;
            const double z1 = tri.z1;
            const double z2 = tri.z2;
            const double z_avg = (z0 + z1 + z2) / 3.0;

            if (h <= z0 + kFlatEps) {
                const double depth = z_avg - h;
                if (depth > kFlatEps) {
                    cut_v.Add(A * depth);
                    cut_a.Add(A);
                } else {
                    zero_a.Add(A);
                }
            } else if (h >= z2 - kFlatEps) {
                const double height = h - z_avg;
                if (height > kFlatEps) {
                    fill_v.Add(A * height);
                    fill_a.Add(A);
                } else {
                    zero_a.Add(A);
                }
            } else if (h <= z1) {
                // z0 < h <= z1：角点 z0 为纯填方尖端，z1 与 z2 为挖方四边形
                const double dh0 = h - z0;
                const double denom = (z1 - z0) * (z2 - z0);
                if (denom > 1e-18) {
                    const double a_fill = A * (dh0 * dh0) / denom;
                    const double v_fill = a_fill * (dh0 / 3.0);
                    const double v_cut = (std::max)(0.0, v_fill - A * (h - z_avg));
                    fill_a.Add(a_fill);
                    cut_a.Add((std::max)(0.0, A - a_fill));
                    fill_v.Add(v_fill);
                    cut_v.Add(v_cut);
                } else {
                    const double diff = h - z_avg;
                    if (diff >= 0.0) {
                        fill_v.Add(A * diff);
                        fill_a.Add(A);
                    } else {
                        cut_v.Add(A * (-diff));
                        cut_a.Add(A);
                    }
                }
            } else {
                // z1 < h < z2：角点 z2 为纯挖方尖端，z0 与 z1 为填方四边形
                const double dh2 = z2 - h;
                const double denom = (z2 - z0) * (z2 - z1);
                if (denom > 1e-18) {
                    const double a_cut = A * (dh2 * dh2) / denom;
                    const double v_cut = a_cut * (dh2 / 3.0);
                    const double v_fill = (std::max)(0.0, v_cut + A * (h - z_avg));
                    cut_a.Add(a_cut);
                    fill_a.Add((std::max)(0.0, A - a_cut));
                    cut_v.Add(v_cut);
                    fill_v.Add(v_fill);
                } else {
                    const double diff = h - z_avg;
                    if (diff >= 0.0) {
                        fill_v.Add(A * diff);
                        fill_a.Add(A);
                    } else {
                        cut_v.Add(A * (-diff));
                        cut_a.Add(A);
                    }
                }
            }
        }

        return {cut_v.sum, fill_v.sum, cut_a.sum, fill_a.sum, zero_a.sum};
    };

    if (num_threads <= 1 || n < 40000) {
        return eval_range(0, n);
    }

    std::vector<VolumeEvalState> partials(num_threads);
    std::vector<std::thread> workers;
    workers.reserve(num_threads);
    const size_t chunk = (n + num_threads - 1) / num_threads;

    for (size_t t = 0; t < num_threads; ++t) {
        const size_t bi = t * chunk;
        if (bi >= n) break;
        const size_t ei = (std::min)(n, bi + chunk);
        workers.emplace_back([&, t, bi, ei]() { partials[t] = eval_range(bi, ei); });
    }
    for (auto& w : workers) {
        if (w.joinable()) w.join();
    }

    VolumeEvalState total{};
    for (const auto& p : partials) {
        total.cut_vol += p.cut_vol;
        total.fill_vol += p.fill_vol;
        total.cut_area += p.cut_area;
        total.fill_area += p.fill_area;
        total.zero_area += p.zero_area;
    }
    return total;
}

}  // namespace

OperationResult BalanceElevationSolver::Solve(
    const TiledTinSurface& original_terrain,
    const BalanceElevationOptions& options,
    BalanceElevationReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = BalanceElevationReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "ratio=" << options.cut_to_fill_ratio
            << ", target_net=" << options.target_net_volume_m3
            << ", tol=" << options.elevation_tolerance_m
            << ", roi_pts=" << options.roi_polygon.size();
    ScopedDiagContext diag_ctx("BALANCE_Z", __func__, ctx_oss.str());

    ExactPredicates::Initialize();

    // 1. 严格入参校验
    if (!original_terrain.IsValid()) {
        const std::string err = "基准原地面三角网无效，无法试算平衡设计标高";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!std::isfinite(options.cut_to_fill_ratio) ||
        options.cut_to_fill_ratio <= 0.01 ||
        options.cut_to_fill_ratio > 10.0) {
        const std::string err = "土方挖填压实折算系数非法（允许范围 (0.01, 10.0]）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (!std::isfinite(options.target_net_volume_m3)) {
        const std::string err = "目标净土方量为非法数值";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    // 2. 规范化可选 ROI 并耳切剖分为凸子三角形（支持任意凹凸闭合场地边界）
    std::vector<Pt2> ccw_roi;
    OperationResult roi_res = NormalizeRoiPolygonCCW(options.roi_polygon, ccw_roi);
    if (!roi_res.IsOk()) {
        diag_ctx.MarkFailed(roi_res.message);
        return roi_res;
    }

    const bool has_roi = !ccw_roi.empty();
    std::vector<RoiSubTriangle> roi_sub_tris;
    double roi_min_x = 0.0, roi_max_x = 0.0, roi_min_y = 0.0, roi_max_y = 0.0;
    if (has_roi) {
        roi_min_x = roi_max_x = ccw_roi[0].x;
        roi_min_y = roi_max_y = ccw_roi[0].y;
        for (const Pt2& p : ccw_roi) {
            if (p.x < roi_min_x) roi_min_x = p.x;
            if (p.x > roi_max_x) roi_max_x = p.x;
            if (p.y < roi_min_y) roi_min_y = p.y;
            if (p.y > roi_max_y) roi_max_y = p.y;
        }
        TriangulateRoiPolygon(ccw_roi, roi_sub_tris);
        if (roi_sub_tris.empty()) {
            const std::string err = "场地范围线 (ROI) 耳切剖分失败，请检查边界是否存在严重自相交";
            diag_ctx.MarkFailed(err);
            return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
        }
    }

    // 3. 一次性提取场地内的全部预排序微元三角形（内部面零裁剪，边缘面精确裁剪）
    const auto& verts = original_terrain.Vertices();
    const auto& tris = original_terrain.Triangles();

    std::vector<FlatPrismTriangle> prisms;
    prisms.reserve(static_cast<size_t>(original_terrain.ActiveTriangleCount()));

    StackPoly2D buf_a, buf_b;
    const size_t roi_edge_n = ccw_roi.size();

    for (const TinTriangle& t : tris) {
        if (!t.is_active) continue;
        if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) continue;

        const Vec3d p0 = verts[t.v[0]].Position();
        const Vec3d p1 = verts[t.v[1]].Position();
        const Vec3d p2 = verts[t.v[2]].Position();

        const Pt2 q0{p0.x, p0.y};
        const Pt2 q1{p1.x, p1.y};
        const Pt2 q2{p2.x, p2.y};
        const double full_area = TriArea2D(q0, q1, q2);
        if (full_area <= 1e-12) continue;

        if (!has_roi) {
            PushSortedPrismTriangle(full_area, p0.z, p1.z, p2.z, prisms);
            continue;
        }

        const double t_min_x = (std::min)({q0.x, q1.x, q2.x});
        const double t_max_x = (std::max)({q0.x, q1.x, q2.x});
        const double t_min_y = (std::min)({q0.y, q1.y, q2.y});
        const double t_max_y = (std::max)({q0.y, q1.y, q2.y});

        if (t_max_x < roi_min_x - 1e-7 || t_min_x > roi_max_x + 1e-7 ||
            t_max_y < roi_min_y - 1e-7 || t_min_y > roi_max_y + 1e-7) {
            continue;
        }

        // 快速判定：若三角形三顶点都在 ROI 内且与 ROI 边无相交、也无 ROI 顶点落入三角形内，直接整面入表
        const bool in0 = PointInPoly2D(q0.x, q0.y, ccw_roi);
        const bool in1 = PointInPoly2D(q1.x, q1.y, ccw_roi);
        const bool in2 = PointInPoly2D(q2.x, q2.y, ccw_roi);

        bool boundary_cross = !(in0 && in1 && in2);
        if (!boundary_cross) {
            for (size_t e = 0; e < roi_edge_n; ++e) {
                const Pt2& ra = ccw_roi[e];
                const Pt2& rb = ccw_roi[(e + 1) % roi_edge_n];
                if ((std::max)(ra.x, rb.x) < t_min_x - 1e-7 ||
                    (std::min)(ra.x, rb.x) > t_max_x + 1e-7 ||
                    (std::max)(ra.y, rb.y) < t_min_y - 1e-7 ||
                    (std::min)(ra.y, rb.y) > t_max_y + 1e-7) {
                    continue;
                }
                if (SegmentsIntersect2D(q0, q1, ra, rb) ||
                    SegmentsIntersect2D(q1, q2, ra, rb) ||
                    SegmentsIntersect2D(q2, q0, ra, rb) ||
                    ExactPredicates::PointInTriangle2D(p0, p1, p2, {ra.x, ra.y, 0.0}) > 0) {
                    boundary_cross = true;
                    break;
                }
            }
        }

        if (!boundary_cross) {
            PushSortedPrismTriangle(full_area, p0.z, p1.z, p2.z, prisms);
            continue;
        }

        // 跨越 ROI 边界的边缘三角形：逐一与 AABB 重叠的凸 ROI 子三角形精确裁剪
        for (const RoiSubTriangle& sub : roi_sub_tris) {
            if (t_max_x < sub.min_x - 1e-7 || t_min_x > sub.max_x + 1e-7 ||
                t_max_y < sub.min_y - 1e-7 || t_min_y > sub.max_y + 1e-7) {
                continue;
            }
            buf_a.Clear();
            buf_a.Push(q0.x, q0.y);
            buf_a.Push(q1.x, q1.y);
            buf_a.Push(q2.x, q2.y);

            ClipPolyByEdgeLeft(buf_a, sub.p0, sub.p1, buf_b);
            if (buf_b.count < 3) continue;
            ClipPolyByEdgeLeft(buf_b, sub.p1, sub.p2, buf_a);
            if (buf_a.count < 3) continue;
            ClipPolyByEdgeLeft(buf_a, sub.p2, sub.p0, buf_b);
            if (buf_b.count < 3) continue;

            // 将交集凸多边形扇形三角化，并在 TIN 三角面上精确线性内插各角点高程
            const Pt2& base_p = buf_b.pts[0];
            const double z_base =
                ExactPredicates::InterpolateZOnTriangle(p0, p1, p2, base_p.x, base_p.y);
            for (size_t k = 1; k + 1 < buf_b.count; ++k) {
                const Pt2& pa = buf_b.pts[k];
                const Pt2& pb = buf_b.pts[k + 1];
                const double sub_a = TriArea2D(base_p, pa, pb);
                if (sub_a <= 1e-12) continue;
                const double za = ExactPredicates::InterpolateZOnTriangle(p0, p1, p2, pa.x, pa.y);
                const double zb = ExactPredicates::InterpolateZOnTriangle(p0, p1, p2, pb.x, pb.y);
                PushSortedPrismTriangle(sub_a, z_base, za, zb, prisms);
            }
        }
    }

    if (prisms.empty()) {
        const std::string err = "指定场地范围 (ROI) 内未包含任何有效原地面三角网面积";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 4. 统计场地内原地面高程极值、总面积与面积加权平均高程（极佳的牛顿法初始猜测点）
    double min_z = (std::numeric_limits<double>::max)();
    double max_z = std::numeric_limits<double>::lowest();
    KahanSum total_area_acc;
    KahanSum area_weighted_z_acc;

    for (const FlatPrismTriangle& tri : prisms) {
        if (tri.z0 < min_z) min_z = tri.z0;
        if (tri.z2 > max_z) max_z = tri.z2;
        total_area_acc.Add(tri.area);
        area_weighted_z_acc.Add(tri.area * ((tri.z0 + tri.z1 + tri.z2) / 3.0));
    }

    const double total_area = total_area_acc.sum;
    if (total_area <= 1e-6) {
        const std::string err = "场地内有效地形投影面积过小 (< 1e-6 m²)，无法求解平衡标高";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }
    const double mean_z = area_weighted_z_acc.sum / total_area;

    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }

    const double ks = options.cut_to_fill_ratio;
    const double target_net = options.target_net_volume_m3;
    const double elev_tol =
        (std::isfinite(options.elevation_tolerance_m) && options.elevation_tolerance_m >= 1e-7)
            ? options.elevation_tolerance_m
            : 1e-4;
    const uint32_t max_iter = (options.max_iterations >= 8) ? options.max_iterations : 64u;

    auto eval_residual = [&](double h, VolumeEvalState& out_ev) -> double {
        out_ev = EvaluateAllPrismsAtElevation(prisms, h, num_threads);
        return out_ev.fill_vol - ks * out_ev.cut_vol - target_net;
    };

    // 5. 自动建立严格包含唯一零点的单调搜索区间 [lo, hi]（兼容任意外借/外运目标净方量）
    double lo = min_z;
    double hi = max_z;
    VolumeEvalState ev_lo{}, ev_hi{};
    double f_lo = eval_residual(lo, ev_lo);
    double f_hi = eval_residual(hi, ev_hi);

    if (f_lo > 0.0) {
        // 即使在最低地面标高处 F(lo) 仍大于 0（说明要求大量净外运弃土），解析外推下界
        const double shift = (f_lo / (ks * total_area)) + 1.0;
        lo -= shift;
        f_lo = eval_residual(lo, ev_lo);
        while (f_lo > 0.0) {
            lo -= (std::max)(10.0, std::abs(f_lo) / (ks * total_area) * 2.0);
            f_lo = eval_residual(lo, ev_lo);
        }
    }
    if (f_hi < 0.0) {
        // 即使在最高地面标高处 F(hi) 仍小于 0（说明要求大量净外借填土），解析外推上界
        const double shift = (-f_hi / total_area) + 1.0;
        hi += shift;
        f_hi = eval_residual(hi, ev_hi);
        while (f_hi < 0.0) {
            hi += (std::max)(10.0, std::abs(f_hi) / total_area * 2.0);
            f_hi = eval_residual(hi, ev_hi);
        }
    }

    // 6. 带严格区间保护的牛顿-二分混合求根器（二次收敛 + 100% 永不发散）
    double h_curr = std::clamp(mean_z + target_net / total_area, lo, hi);
    VolumeEvalState ev_curr{};
    double f_curr = 0.0;
    uint32_t iter_used = 0;
    bool converged = false;

    const double vol_tol = (std::max)(1e-4, total_area * elev_tol * 0.1);

    for (uint32_t iter = 1; iter <= max_iter; ++iter) {
        iter_used = iter;
        f_curr = eval_residual(h_curr, ev_curr);

        if (std::abs(f_curr) <= vol_tol || (hi - lo) <= elev_tol) {
            converged = true;
            break;
        }

        if (f_curr < 0.0) {
            lo = h_curr;
        } else {
            hi = h_curr;
        }

        // 解析一阶导数 F'(H) = A_fill(H) + ks * A_cut(H) + 0.5 * (1 + ks) * A_zero(H)
        const double df = ev_curr.fill_area + ks * ev_curr.cut_area +
                          0.5 * (1.0 + ks) * ev_curr.zero_area;
        double h_next = 0.5 * (lo + hi);
        if (df > 1e-9) {
            const double newton_h = h_curr - f_curr / df;
            const double margin = 0.02 * (hi - lo);
            if (newton_h > lo + margin && newton_h < hi - margin) {
                h_next = newton_h;
            }
        }
        h_curr = h_next;
    }

    if (!converged) {
        f_curr = eval_residual(h_curr, ev_curr);
        converged = (std::abs(f_curr) <= vol_tol * 10.0 || (hi - lo) <= elev_tol * 2.0);
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.balanced_local_z = h_curr;
    out_report.cut_volume_m3 = ev_curr.cut_vol;
    out_report.fill_volume_m3 = ev_curr.fill_vol;
    out_report.effective_fill_from_cut_m3 = ks * ev_curr.cut_vol;
    out_report.residual_volume_m3 = f_curr;
    out_report.total_area_m2 = total_area;
    out_report.cut_area_m2 = ev_curr.cut_area;
    out_report.fill_area_m2 = ev_curr.fill_area;
    out_report.zero_area_m2 = ev_curr.zero_area;
    out_report.min_terrain_local_z = min_z;
    out_report.max_terrain_local_z = max_z;
    out_report.mean_terrain_local_z = mean_z;
    out_report.iterations = iter_used;
    out_report.converged = converged;
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[BALANCE_Z] 平衡标高试算完成: local_z=%.4f m, cut=%.2f m³, fill=%.2f m³, residual=%.4f m³, iter=%u, 耗时 %.2f ms",
        out_report.balanced_local_z,
        out_report.cut_volume_m3,
        out_report.fill_volume_m3,
        out_report.residual_volume_m3,
        out_report.iterations,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

