#pragma once
/**
 * @file slope_grading_internal.hpp
 * @brief 多级放坡引擎内部模块化共享数据结构与子模块契约声明
 *
 * 模块拆分架构（遵循高内聚、低耦合软件工程规范）：
 *   - `slope_grading_geometry.cpp`：二维/三维多边形清洗、CCW 方向规范化、按步长重采样、
 *     平滑角平分线偏移向量计算、向内最大安全收缩距离约束、点在多边形内判定与零越界耳切三角化；
 *   - `slope_grading_daylight.cpp`：沿每个基准断面逐级推进坡面与马道、自动挖填方向决策、
 *     最后一级边坡自动延长与原地面 TIN 二分精确求交、规范化等长环表（Canonical Ring Grid）生成；
 *   - `slope_grading.cpp`：对外接口总控、水密坡体网格拼装、原地面安全裁剪缝合及高精度土方算量。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/slope_grading.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel::grading_detail {

/**
 * @brief 三角网区域类型编码常量（与 TinTriangle::region_tag 及前端着色器对齐）
 */
constexpr uint16_t kRegionOriginalTerrain = 0;
constexpr uint16_t kRegionFillSlope = 1;
constexpr uint16_t kRegionCutSlope = 2;
constexpr uint16_t kRegionBerm = 3;
constexpr uint16_t kRegionBasePad = 4;

/**
 * @brief 放坡顶点简码常量（>= 100 供前端着色器区分工程设计面与原地面）
 */
constexpr uint16_t kCodeBasePad = 100;
constexpr uint16_t kCodeFillSlope = 101;
constexpr uint16_t kCodeCutSlope = 102;
constexpr uint16_t kCodeBerm = 103;
constexpr uint16_t kCodeDaylight = 104;

/**
 * @brief 基准轮廓重采样后的单个三维放坡控制断面
 */
struct PerimeterStation {
    Vec3d base_pos{0.0, 0.0, 0.0};      ///< 基准轮廓点局部三维坐标
    double dir_x = 1.0;                 ///< 放坡水平延伸方向 X（已含角平分线斜接因子）
    double dir_y = 0.0;                 ///< 放坡水平延伸方向 Y（已含角平分线斜接因子）
    double miter_scale = 1.0;           ///< 当前断面斜接放大系数 [1.0 .. 2.2]
    double max_inward_dist = 1e9;       ///< 向内放坡时本断面的安全最大收缩水平距离（米）
};

/**
 * @brief 规范化等长环表中的单个环带属性描述符
 *
 * 拓扑约定：
 *   - 共有 `ring_count = 1 + 2 * stages.size()` 条环：
 *       * ring 0            : 基准设计轮廓环
 *       * ring (2*s + 1)    : 第 s 级边坡终点环（坡底或坡顶）
 *       * ring (2*s + 2)    : 第 s 级马道外缘环（若无马道则与上一环重合）
 *   - 任意环 `r` 的顶点数均严格等于 `stations.size()`，从根本上杜绝跨环变长下标越界！
 */
struct RingNode {
    Vec3d pos{0.0, 0.0, 0.0};           ///< 本节点局部三维坐标
    bool is_clamped_after_daylight = false;  ///< 是否因前面已落地/收口而与上一环节点完全重合
    bool is_cut_slope = false;          ///< true = 挖方边坡（向上放坡），false = 填方边坡（向下放坡）
    uint16_t code_id = kCodeBasePad;    ///< 顶点工程简码
};

/**
 * @brief 多级放坡断面求解器完整输出结果
 */
struct CanonicalGradingGrid {
    size_t station_count = 0;                           ///< 环向断面总数 M (>= 3)
    size_t ring_count = 0;                              ///< 规范化径向环总数 R = 1 + 2 * stages.size()
    std::vector<std::vector<RingNode>> rings;           ///< 严格满足 rings.size() == R 且 rings[r].size() == M
    std::vector<uint16_t> strip_region_tags;            ///< 每条环带 (r -> r+1) 的基础区域类型，长度 R - 1
    std::vector<Vec3d> daylight_polyline;               ///< 封闭外缘/坡脚线三维坐标序列（长度 M + 1 闭环或 M）
    std::vector<bool> station_daylight_hit;             ///< 各断面是否真正命中原地面，长度 M
    uint32_t max_stage_reached = 0;                     ///< 实际参与放坡的最大级数
    bool all_stations_daylighted = false;               ///< 是否全部断面均成功与原地面交汇
    bool inward_bottom_collapsed = false;               ///< 向内放坡是否已完全收缩至中心点
};

// ==============================================================================
// 几何子模块接口（实现位于 src/slope_grading_geometry.cpp）
// ==============================================================================

/**
 * @brief 计算二维简单多边形有向面积（逆时针 CCW 为正，顺时针 CW 为负）
 */
[[nodiscard]] double ComputeSignedArea2D(const std::vector<Vec3d>& poly) noexcept;

/**
 * @brief 清洗输入多边形（过滤非法 NaN/Inf、相邻重合点、首尾重复点，并规范为逆时针 CCW 顺序）
 */
[[nodiscard]] OperationResult SanitizeAndNormalizePolygonCCW(
    const std::vector<Vec3d>& raw_polygon,
    bool use_uniform_z,
    double uniform_z,
    std::vector<Vec3d>& out_clean_ccw);

/**
 * @brief 沿基准多边形边缘按步长加密并计算每个断面的平滑外扩/内收方向与向内最大安全收缩距离
 */
[[nodiscard]] OperationResult BuildPerimeterStations(
    const std::vector<Vec3d>& clean_ccw_poly,
    GradingDirection direction,
    double sample_step_m,
    std::vector<PerimeterStation>& out_stations);

/**
 * @brief 判断二维点 (px, py) 是否位于简单多边形内部（射线奇偶法）
 */
[[nodiscard]] bool PointInPolygon2D(
    double px,
    double py,
    const std::vector<Vec3d>& poly) noexcept;

/**
 * @brief 鲁棒零越界耳切法二维简单多边形三角化（输入顶点下标序列，输出 CCW 三角形顶点三元组）
 * @param vertices 全局顶点表（只读）
 * @param ring_vertex_ids 按逆时针 CCW 排列的闭合多边形顶点全局下标序列
 * @param out_triangles 输出三角形顶点下标三元组 [v0, v1, v2]
 */
void TriangulatePolygonEarClippingSafe(
    const std::vector<TinVertex>& vertices,
    const std::vector<uint32_t>& ring_vertex_ids,
    std::vector<std::array<uint32_t, 3>>& out_triangles) noexcept;

// ==============================================================================
// 断面放坡推进与原地面求交子模块接口（实现位于 src/slope_grading_daylight.cpp）
// ==============================================================================

/**
 * @brief 沿全部基准断面执行多级放坡推进、最后一级自动延长与原地面精确二分求交，生成规范化等长环表
 */
[[nodiscard]] OperationResult SolveCanonicalGradingGrid(
    const TiledTinSurface& original_terrain,
    const std::vector<PerimeterStation>& stations,
    const MultiStageGradingOptions& options,
    CanonicalGradingGrid& out_grid);

}  // namespace geo_kernel::grading_detail

