/**
 * @file tin_selection_ops.cpp
 * @brief AutoCAD 风格三角网三角形视锥体窗选/窗交精确求交与批量删除实现
 */

#include "geo_kernel/tin_selection_ops.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <string>
#include <unordered_set>
#include <utility>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

/**
 * @brief 判断单个三维点到平面的有向距离 (>= 0 表示在选框内侧)
 */
inline double PlaneSignedDist(const double plane[4], const Vec3d& p) noexcept {
    return plane[0] * p.x + plane[1] * p.y + plane[2] * p.z + plane[3];
}

/**
 * @brief 空间瓦片 AABB 快速视锥剔除（Positive Vertex Test）
 *        若包围盒在任意裁剪平面上的最内侧顶点仍处于外侧，则整块瓦片 100% 在选框外
 */
bool IsBoxOutsideFrustum4(const BoundingBox3d& box, const double planes[4][4]) noexcept {
    if (!box.IsValid()) {
        return true;
    }
    for (int i = 0; i < 4; ++i) {
        const double a = planes[i][0];
        const double b = planes[i][1];
        const double c = planes[i][2];
        const double d = planes[i][3];
        const double px = (a >= 0.0) ? box.max_pt.x : box.min_pt.x;
        const double py = (b >= 0.0) ? box.max_pt.y : box.min_pt.y;
        const double pz = (c >= 0.0) ? box.max_pt.z : box.min_pt.z;
        if (a * px + b * py + c * pz + d < -1e-7) {
            return true;
        }
    }
    return false;
}

/**
 * @brief 判断三维三角形是否完全位于 4 个选框裁剪平面内部（AutoCAD Window 窗选规则）
 */
bool IsTriangleCompletelyInsideFrustum4(
    const Vec3d& p0,
    const Vec3d& p1,
    const Vec3d& p2,
    const double planes[4][4]) noexcept {
    constexpr double kEps = -1e-7;
    for (int i = 0; i < 4; ++i) {
        if (PlaneSignedDist(planes[i], p0) < kEps ||
            PlaneSignedDist(planes[i], p1) < kEps ||
            PlaneSignedDist(planes[i], p2) < kEps) {
            return false;
        }
    }
    return true;
}

/**
 * @brief 使用栈上零分配 3D Sutherland-Hodgman 算法精确判定三角形是否与 4 平面选框视锥体相交
 *        （AutoCAD Crossing 窗交规则：涵盖顶点在内、边相交以及超大三角形腹面穿过选框等全部场景）
 */
bool DoesTriangleIntersectFrustum4(
    const Vec3d& p0,
    const Vec3d& p1,
    const Vec3d& p2,
    const double planes[4][4]) noexcept {
    // 单个三角形经过 4 次平面裁剪后最多产生 7 个顶点，固定 12 槽栈缓冲区零堆分配
    std::array<Vec3d, 12> poly_a{};
    std::array<Vec3d, 12> poly_b{};
    poly_a[0] = p0;
    poly_a[1] = p1;
    poly_a[2] = p2;
    size_t count_a = 3;

    constexpr double kEps = -1e-7;

    for (int pl = 0; pl < 4; ++pl) {
        if (count_a == 0) {
            return false;
        }
        size_t count_b = 0;
        Vec3d prev = poly_a[count_a - 1];
        double prev_d = PlaneSignedDist(planes[pl], prev);

        for (size_t i = 0; i < count_a; ++i) {
            const Vec3d curr = poly_a[i];
            const double curr_d = PlaneSignedDist(planes[pl], curr);

            if (curr_d >= kEps) {
                if (prev_d < kEps && count_b < poly_b.size()) {
                    const double denom = prev_d - curr_d;
                    const double t = (std::abs(denom) > 1e-18) ? (prev_d / denom) : 0.5;
                    poly_b[count_b++] = prev + (curr - prev) * t;
                }
                if (count_b < poly_b.size()) {
                    poly_b[count_b++] = curr;
                }
            } else if (prev_d >= kEps && count_b < poly_b.size()) {
                const double denom = prev_d - curr_d;
                const double t = (std::abs(denom) > 1e-18) ? (prev_d / denom) : 0.5;
                poly_b[count_b++] = prev + (curr - prev) * t;
            }

            prev = curr;
            prev_d = curr_d;
        }

        poly_a = poly_b;
        count_a = count_b;
    }

    return count_a > 0;
}

}  // namespace

void SelectTinTrianglesInFrustum(
    const TiledTinSurface& tin,
    const double frustum_4_planes[4][4],
    bool crossing_mode,
    uint32_t max_results,
    std::vector<uint32_t>& out_triangle_ids) {
    out_triangle_ids.clear();
    if (!tin.IsValid()) {
        return;
    }

    const auto& verts = tin.Vertices();
    const auto& tris = tin.Triangles();
    const auto& tiles = tin.Tiles();

    const size_t limit = (max_results > 0) ? static_cast<size_t>(max_results) : tris.size();
    out_triangle_ids.reserve((std::min<size_t>)(limit, 4096));

    for (const TinSpatialTile& tile : tiles) {
        if (tile.triangle_indices.empty()) {
            continue;
        }
        // 第一级 O(1) 空间瓦片包围盒裁剪
        if (IsBoxOutsideFrustum4(tile.bounds, frustum_4_planes)) {
            continue;
        }

        for (uint32_t tid : tile.triangle_indices) {
            if (tid >= tris.size()) {
                continue;
            }
            const TinTriangle& t = tris[tid];
            if (!t.is_active) {
                continue;
            }
            if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) {
                continue;
            }

            const Vec3d p0 = verts[t.v[0]].Position();
            const Vec3d p1 = verts[t.v[1]].Position();
            const Vec3d p2 = verts[t.v[2]].Position();

            const bool matched = crossing_mode
                ? DoesTriangleIntersectFrustum4(p0, p1, p2, frustum_4_planes)
                : IsTriangleCompletelyInsideFrustum4(p0, p1, p2, frustum_4_planes);

            if (matched) {
                out_triangle_ids.push_back(tid);
                if (out_triangle_ids.size() >= limit) {
                    return;
                }
            }
        }
    }
}

uint32_t ExtractTinTrianglesGeometry(
    const TiledTinSurface& tin,
    const std::vector<uint32_t>& triangle_ids,
    std::vector<double>& out_xyz_flat) {
    out_xyz_flat.clear();
    if (!tin.IsValid() || triangle_ids.empty()) {
        return 0;
    }

    const auto& verts = tin.Vertices();
    const auto& tris = tin.Triangles();
    out_xyz_flat.reserve(triangle_ids.size() * 9u);

    uint32_t valid_count = 0;
    for (uint32_t tid : triangle_ids) {
        if (tid >= tris.size()) {
            continue;
        }
        const TinTriangle& t = tris[tid];
        if (!t.is_active) {
            continue;
        }
        if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) {
            continue;
        }

        const TinVertex& v0 = verts[t.v[0]];
        const TinVertex& v1 = verts[t.v[1]];
        const TinVertex& v2 = verts[t.v[2]];

        out_xyz_flat.push_back(v0.x);
        out_xyz_flat.push_back(v0.y);
        out_xyz_flat.push_back(v0.z);
        out_xyz_flat.push_back(v1.x);
        out_xyz_flat.push_back(v1.y);
        out_xyz_flat.push_back(v1.z);
        out_xyz_flat.push_back(v2.x);
        out_xyz_flat.push_back(v2.y);
        out_xyz_flat.push_back(v2.z);
        ++valid_count;
    }

    return valid_count;
}

OperationResult DeleteTinTrianglesBatch(
    TiledTinSurface& tin,
    const std::vector<uint32_t>& triangle_ids,
    uint32_t& out_deleted_count) {
    out_deleted_count = 0;
    if (!tin.IsValid()) {
        return OperationResult::Fail(StatusCode::kEmptyDataset, "目标三角网为空，无法删除三角形");
    }
    if (triangle_ids.empty()) {
        return OperationResult::Ok();
    }

    const auto& old_verts = tin.Vertices();
    const auto& old_tris = tin.Triangles();
    const double tile_size = tin.TileSize();

    // 使用位标记数组 O(1) 判定每个三角形是否待删除，兼容重复或乱序索引输入
    std::vector<uint8_t> delete_flags(old_tris.size(), 0);
    for (uint32_t tid : triangle_ids) {
        if (tid < old_tris.size() && old_tris[tid].is_active && delete_flags[tid] == 0) {
            delete_flags[tid] = 1;
            ++out_deleted_count;
        }
    }

    if (out_deleted_count == 0) {
        return OperationResult::Ok();
    }

    // 保留所有未被删除的活跃三角形，并重算完整邻接表与空间瓦片索引
    std::vector<TinVertex> new_verts = old_verts;
    std::vector<TinTriangle> remaining_tris;
    remaining_tris.reserve(old_tris.size() > out_deleted_count ? (old_tris.size() - out_deleted_count) : 0);

    for (size_t i = 0; i < old_tris.size(); ++i) {
        if (!old_tris[i].is_active || delete_flags[i] != 0) {
            continue;
        }
        TinTriangle kept = old_tris[i];
        kept.is_active = 1;
        remaining_tris.push_back(kept);
    }

    if (remaining_tris.empty()) {
        tin.Clear();
        GEO_LOG_INFO(
            "[TIN_SEL] 批量删除了全部剩余的 %u 个三角形，当前三角网已清空",
            out_deleted_count);
        return OperationResult::Ok();
    }

    OperationResult rebuild_res =
        tin.BuildFromCustomMesh(std::move(new_verts), std::move(remaining_tris), tile_size);
    if (!rebuild_res.IsOk()) {
        GEO_REPORT_DETAILED_ERROR("TIN_SEL", "批量删除三角形后重建邻接网格失败: " + rebuild_res.message);
        return rebuild_res;
    }

    GEO_LOG_INFO(
        "[TIN_SEL] 批量删除三角形完成: deleted=%u, remaining=%llu",
        out_deleted_count,
        static_cast<unsigned long long>(tin.ActiveTriangleCount()));
    return OperationResult::Ok();
}

}  // namespace geo_kernel

