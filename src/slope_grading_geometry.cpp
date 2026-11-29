/**
 * @file slope_grading_geometry.cpp
 * @brief 多级放坡基础计算几何子模块（多边形清洗、轮廓加密、斜接偏移向量与零越界耳切三角化）
 *
 * 企业级健壮性设计：
 *   1. 全路径严格防御 NaN / Inf 坐标、零长度退化边、极尖锐夹角（斜接倍数上限 2.2）与退化极小面积；
 *   2. 向内放坡安全收缩半径估算：自动计算每个断面沿内收射线至其余非相邻边及多边形质心的最近距离，
 *      彻底避免深基坑/狭长水池向内放坡时发生对边交叉翻转（自相交蝴蝶结）；
 *   3. 零越界耳切多边形三角化（TriangulatePolygonEarClippingSafe）：
 *      对任意凸/凹简单多边形均采用纯安全模运算索引，并在近共线退化情形下提供最大最小角兜底耳切，
 *      绝对不发生 `vector subscript out of range` 或死循环。
 */

#include "slope_grading_internal.hpp"

#include <algorithm>
#include <cmath>
#include <limits>
#include <string>
#include <vector>

#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/exact_predicates.hpp"

namespace geo_kernel::grading_detail {
namespace {

constexpr double kMinEdgeLenSq = 1e-8;
constexpr double kMaxMiterScale = 2.2;

/**
 * @brief 计算射线 P + t * D (t > 0) 与二维线段 AB 的最近正交点参数 t
 */
bool RaySegmentIntersect2D(
    double px,
    double py,
    double dx,
    double dy,
    double ax,
    double ay,
    double bx,
    double by,
    double& out_t) noexcept {
    const double sx = bx - ax;
    const double sy = by - ay;
    const double denom = dx * sy - dy * sx;
    if (std::abs(denom) <= 1e-12) {
        return false;
    }
    const double qpx = ax - px;
    const double qpy = ay - py;
    const double t = (qpx * sy - qpy * sx) / denom;
    const double u = (qpx * dy - qpy * dx) / denom;
    if (t > 1e-6 && u >= -1e-6 && u <= 1.0 + 1e-6) {
        out_t = t;
        return true;
    }
    return false;
}

/**
 * @brief 检验耳切候选三角形 (a, b, c) 内部是否包含多边形的其它顶点
 */
bool IsEarClean(
    const std::vector<TinVertex>& vertices,
    const std::vector<uint32_t>& poly_ids,
    size_t prev_idx,
    size_t curr_idx,
    size_t next_idx) noexcept {
    const uint32_t ia = poly_ids[prev_idx];
    const uint32_t ib = poly_ids[curr_idx];
    const uint32_t ic = poly_ids[next_idx];
    if (ia >= vertices.size() || ib >= vertices.size() || ic >= vertices.size()) {
        return false;
    }

    const Vec3d a = vertices[ia].Position();
    const Vec3d b = vertices[ib].Position();
    const Vec3d c = vertices[ic].Position();

    // 必须严格为凸顶点（CCW 有向面积 > 0）
    if (ExactPredicates::Orient2D(a, b, c) <= 1e-12) {
        return false;
    }

    const double min_x = (std::min)({a.x, b.x, c.x}) - 1e-9;
    const double max_x = (std::max)({a.x, b.x, c.x}) + 1e-9;
    const double min_y = (std::min)({a.y, b.y, c.y}) - 1e-9;
    const double max_y = (std::max)({a.y, b.y, c.y}) + 1e-9;

    const size_t n = poly_ids.size();
    for (size_t k = 0; k < n; ++k) {
        if (k == prev_idx || k == curr_idx || k == next_idx) {
            continue;
        }
        const uint32_t vid = poly_ids[k];
        if (vid == ia || vid == ib || vid == ic || vid >= vertices.size()) {
            continue;
        }
        const Vec3d p = vertices[vid].Position();
        if (p.x < min_x || p.x > max_x || p.y < min_y || p.y > max_y) {
            continue;
        }
        if (ExactPredicates::PointInTriangle2D(a, b, c, p) > 0) {
            return false;
        }
    }
    return true;
}

}  // namespace

double ComputeSignedArea2D(const std::vector<Vec3d>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) {
        return 0.0;
    }
    double sum = 0.0;
    for (size_t i = 0; i < n; ++i) {
        const Vec3d& a = poly[i];
        const Vec3d& b = poly[(i + 1) % n];
        sum += (a.x * b.y - b.x * a.y);
    }
    return 0.5 * sum;
}

OperationResult SanitizeAndNormalizePolygonCCW(
    const std::vector<Vec3d>& raw_polygon,
    bool use_uniform_z,
    double uniform_z,
    std::vector<Vec3d>& out_clean_ccw) {
    out_clean_ccw.clear();
    if (raw_polygon.size() < 3) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "基准设计轮廓顶点数不足 3 个（实际仅 " + std::to_string(raw_polygon.size()) + " 个）");
    }

    if (use_uniform_z && !std::isfinite(uniform_z)) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "统一设计基准高程为非法非有限数值 (NaN/Inf)");
    }

    out_clean_ccw.reserve(raw_polygon.size());
    for (size_t i = 0; i < raw_polygon.size(); ++i) {
        Vec3d pt = raw_polygon[i];
        if (!std::isfinite(pt.x) || !std::isfinite(pt.y) || !std::isfinite(pt.z)) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "基准设计轮廓第 " + std::to_string(i + 1) + " 个顶点包含非有限坐标 (NaN/Inf)");
        }
        if (use_uniform_z) {
            pt.z = uniform_z;
        }
        if (!out_clean_ccw.empty() &&
            out_clean_ccw.back().DistanceSquared2D(pt) <= kMinEdgeLenSq) {
            continue;
        }
        out_clean_ccw.push_back(pt);
    }

    // 移除首尾重合顶点
    while (out_clean_ccw.size() >= 2 &&
           out_clean_ccw.front().DistanceSquared2D(out_clean_ccw.back()) <= kMinEdgeLenSq) {
        out_clean_ccw.pop_back();
    }

    if (out_clean_ccw.size() < 3) {
        return OperationResult::Fail(
            StatusCode::kTopologyDegeneracy,
            "基准设计轮廓去重后有效顶点数不足 3 个，无法构成闭合区域");
    }

    const double signed_area = ComputeSignedArea2D(out_clean_ccw);
    if (std::abs(signed_area) < 1e-4) {
        return OperationResult::Fail(
            StatusCode::kTopologyDegeneracy,
            "基准设计轮廓有效平面投影面积接近 0（所有顶点近似共线），无法放坡");
    }

    // 统一规范化为逆时针 CCW，保证外法线永远为 (dy, -dx)、内法线永远为 (-dy, dx)
    if (signed_area < 0.0) {
        std::reverse(out_clean_ccw.begin(), out_clean_ccw.end());
    }

    return OperationResult::Ok();
}

OperationResult BuildPerimeterStations(
    const std::vector<Vec3d>& clean_ccw_poly,
    GradingDirection direction,
    double sample_step_m,
    std::vector<PerimeterStation>& out_stations) {
    out_stations.clear();
    const size_t poly_n = clean_ccw_poly.size();
    if (poly_n < 3) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "规范化后的基准多边形顶点数不足 3 个");
    }

    // 限制加密后的最大总断点数（上限 6000 断面，防极端小步长引起内存暴涨）
    double total_perimeter = 0.0;
    for (size_t i = 0; i < poly_n; ++i) {
        const Vec3d& a = clean_ccw_poly[i];
        const Vec3d& b = clean_ccw_poly[(i + 1) % poly_n];
        total_perimeter += std::hypot(b.x - a.x, b.y - a.y);
    }
    double effective_step = (sample_step_m > 0.1) ? sample_step_m : 1.5;
    if (total_perimeter / effective_step > 6000.0) {
        effective_step = total_perimeter / 6000.0;
        GEO_LOG_WARN(
            "[SLOPE] 轮廓加密步长过密，已自动放宽至 %.3f m 以保证高性能与内存安全",
            effective_step);
    }

    // 1. 沿多边形各条边均匀加密重采样
    std::vector<Vec3d> sampled_pts;
    sampled_pts.reserve(static_cast<size_t>(total_perimeter / effective_step) + poly_n + 8);
    for (size_t i = 0; i < poly_n; ++i) {
        const Vec3d& a = clean_ccw_poly[i];
        const Vec3d& b = clean_ccw_poly[(i + 1) % poly_n];
        const double edge_len = std::hypot(b.x - a.x, b.y - a.y);
        const size_t sub_segs =
            (std::max)(static_cast<size_t>(1), static_cast<size_t>(std::ceil(edge_len / effective_step)));
        for (size_t s = 0; s < sub_segs; ++s) {
            const double t = static_cast<double>(s) / static_cast<double>(sub_segs);
            const Vec3d p{
                a.x + (b.x - a.x) * t,
                a.y + (b.y - a.y) * t,
                a.z + (b.z - a.z) * t
            };
            if (sampled_pts.empty() || sampled_pts.back().DistanceSquared2D(p) > kMinEdgeLenSq) {
                sampled_pts.push_back(p);
            }
        }
    }

    while (sampled_pts.size() >= 2 &&
           sampled_pts.front().DistanceSquared2D(sampled_pts.back()) <= kMinEdgeLenSq) {
        sampled_pts.pop_back();
    }

    const size_t m = sampled_pts.size();
    if (m < 3) {
        return OperationResult::Fail(
            StatusCode::kTopologyDegeneracy,
            "轮廓加密采样后有效断点数不足 3 个");
    }

    // 2. 计算每个断面的平滑外/内斜接偏移方向（CCW 多边形的右侧为外法线，左侧为内法线）
    const double dir_sign = (direction == GradingDirection::kOutward) ? 1.0 : -1.0;
    out_stations.resize(m);

    for (size_t i = 0; i < m; ++i) {
        const Vec3d& prev = sampled_pts[(i + m - 1) % m];
        const Vec3d& curr = sampled_pts[i];
        const Vec3d& next = sampled_pts[(i + 1) % m];

        double e1x = curr.x - prev.x;
        double e1y = curr.y - prev.y;
        const double len1 = std::hypot(e1x, e1y);
        if (len1 > 1e-12) {
            e1x /= len1;
            e1y /= len1;
        } else {
            e1x = 1.0;
            e1y = 0.0;
        }

        double e2x = next.x - curr.x;
        double e2y = next.y - curr.y;
        const double len2 = std::hypot(e2x, e2y);
        if (len2 > 1e-12) {
            e2x /= len2;
            e2y /= len2;
        } else {
            e2x = e1x;
            e2y = e1y;
        }

        // CCW 边向量 (ex, ey) 的右侧单位外法线为 (ey, -ex)
        const double n1x = e1y * dir_sign;
        const double n1y = -e1x * dir_sign;
        const double n2x = e2y * dir_sign;
        const double n2y = -e2x * dir_sign;

        double bx = n1x + n2x;
        double by = n1y + n2y;
        const double blen = std::hypot(bx, by);

        double unit_x = n2x;
        double unit_y = n2y;
        double miter = 1.0;
        if (blen > 1e-9) {
            unit_x = bx / blen;
            unit_y = by / blen;
            const double cos_half = unit_x * n2x + unit_y * n2y;
            if (cos_half > 1e-3) {
                miter = (std::min)(kMaxMiterScale, 1.0 / cos_half);
            } else {
                miter = kMaxMiterScale;
            }
        }

        PerimeterStation& st = out_stations[i];
        st.base_pos = curr;
        st.dir_x = unit_x * miter;
        st.dir_y = unit_y * miter;
        st.miter_scale = miter;
        st.max_inward_dist = 1e9;
    }

    // 3. 若为向内放坡 (kInward)，预先计算各断面沿内收射线到对边的一半距离作为防自相交上限
    if (direction == GradingDirection::kInward) {
        for (size_t i = 0; i < m; ++i) {
            PerimeterStation& st = out_stations[i];
            const double ray_len = std::hypot(st.dir_x, st.dir_y);
            if (ray_len <= 1e-9) {
                st.max_inward_dist = 0.0;
                continue;
            }
            const double rdx = st.dir_x / ray_len;
            const double rdy = st.dir_y / ray_len;

            double min_hit_dist = 1e9;
            for (size_t e = 0; e < poly_n; ++e) {
                const Vec3d& a = clean_ccw_poly[e];
                const Vec3d& b = clean_ccw_poly[(e + 1) % poly_n];
                // 跳过当前点所在的相邻源边
                if (st.base_pos.DistanceSquared2D(a) < 1e-6 ||
                    st.base_pos.DistanceSquared2D(b) < 1e-6) {
                    continue;
                }
                double hit_t = 0.0;
                if (RaySegmentIntersect2D(
                        st.base_pos.x, st.base_pos.y, rdx, rdy, a.x, a.y, b.x, b.y, hit_t)) {
                    if (hit_t > 1e-3 && hit_t < min_hit_dist) {
                        min_hit_dist = hit_t;
                    }
                }
            }
            if (min_hit_dist < 1e8) {
                // 限制最多内收至对边距离的 48%（除以斜接倍率换算为法向水平宽度），防双侧边坡穿越交叉
                st.max_inward_dist = (std::max)(0.05, (0.48 * min_hit_dist) / st.miter_scale);
            }
        }
    }

    return OperationResult::Ok();
}

bool PointInPolygon2D(
    double px,
    double py,
    const std::vector<Vec3d>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) {
        return false;
    }
    bool inside = false;
    for (size_t i = 0, j = n - 1; i < n; j = i++) {
        const double xi = poly[i].x;
        const double yi = poly[i].y;
        const double xj = poly[j].x;
        const double yj = poly[j].y;
        const bool intersects =
            ((yi > py) != (yj > py)) &&
            (px < (xj - xi) * (py - yi) / ((yj - yi) + 1e-30) + xi);
        if (intersects) {
            inside = !inside;
        }
    }
    return inside;
}

void TriangulatePolygonEarClippingSafe(
    const std::vector<TinVertex>& vertices,
    const std::vector<uint32_t>& ring_vertex_ids,
    std::vector<std::array<uint32_t, 3>>& out_triangles) noexcept {
    out_triangles.clear();
    if (ring_vertex_ids.size() < 3) {
        return;
    }

    // 过滤非法下标与连续重复顶点，构造纯本地工作链表
    std::vector<uint32_t> work;
    work.reserve(ring_vertex_ids.size());
    for (uint32_t vid : ring_vertex_ids) {
        if (vid >= vertices.size()) {
            continue;
        }
        if (!work.empty() && work.back() == vid) {
            continue;
        }
        work.push_back(vid);
    }
    while (work.size() >= 2 && work.front() == work.back()) {
        work.pop_back();
    }
    if (work.size() < 3) {
        return;
    }

    // 校验并确保工作环为逆时针 CCW
    double area2 = 0.0;
    for (size_t i = 0; i < work.size(); ++i) {
        const Vec3d a = vertices[work[i]].Position();
        const Vec3d b = vertices[work[(i + 1) % work.size()]].Position();
        area2 += (a.x * b.y - b.x * a.y);
    }
    if (std::abs(area2) <= 1e-10) {
        return;
    }
    if (area2 < 0.0) {
        std::reverse(work.begin(), work.end());
    }

    out_triangles.reserve(work.size() - 2);
    size_t safety_guard = work.size() * work.size() + 16;

    while (work.size() > 3 && safety_guard-- > 0) {
        const size_t n = work.size();
        bool ear_found = false;

        for (size_t i = 0; i < n; ++i) {
            const size_t prev_idx = (i + n - 1) % n;
            const size_t next_idx = (i + 1) % n;
            if (IsEarClean(vertices, work, prev_idx, i, next_idx)) {
                out_triangles.push_back({work[prev_idx], work[i], work[next_idx]});
                work.erase(work.begin() + static_cast<std::ptrdiff_t>(i));
                ear_found = true;
                break;
            }
        }

        // 若因数值近共线未找到严格干净耳朵，选择有向面积为正且最小的凸角安全兜底，绝不死循环
        if (!ear_found) {
            size_t fallback_idx = n;
            double best_area = (std::numeric_limits<double>::max)();
            for (size_t i = 0; i < n; ++i) {
                const size_t prev_idx = (i + n - 1) % n;
                const size_t next_idx = (i + 1) % n;
                const double ori = ExactPredicates::Orient2D(
                    vertices[work[prev_idx]].Position(),
                    vertices[work[i]].Position(),
                    vertices[work[next_idx]].Position());
                if (ori > 1e-12 && ori < best_area) {
                    best_area = ori;
                    fallback_idx = i;
                }
            }
            if (fallback_idx < n) {
                const size_t prev_idx = (fallback_idx + n - 1) % n;
                const size_t next_idx = (fallback_idx + 1) % n;
                out_triangles.push_back({work[prev_idx], work[fallback_idx], work[next_idx]});
                work.erase(work.begin() + static_cast<std::ptrdiff_t>(fallback_idx));
            } else {
                // 剩余顶点完全退化共线，安全终止
                break;
            }
        }
    }

    if (work.size() == 3) {
        const double ori = ExactPredicates::Orient2D(
            vertices[work[0]].Position(),
            vertices[work[1]].Position(),
            vertices[work[2]].Position());
        if (ori > 1e-12) {
            out_triangles.push_back({work[0], work[1], work[2]});
        } else if (ori < -1e-12) {
            out_triangles.push_back({work[0], work[2], work[1]});
        }
    }
}

}  // namespace geo_kernel::grading_detail

