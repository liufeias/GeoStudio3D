#pragma once
/**
 * @file hydrology_analysis.hpp
 * @brief 企业级场地水文排水分析（坡面流向 / 低洼积水坑检测 / 落水径流追踪）与三维贴地精密量测引擎 (v2.8.0)
 *
 * 土木工程施工质检与场地防洪排涝核心能力：
 *   1. 【场地低洼积水风险检测与坡面流向分析 (`HydrologyAnalyzer::AnalyzeSurface`)】：
 *      - 采用水文学经典 **Priority-Flood（优先队列漫水填充，Barnes 2014）** 算法，以 $O(N \log N)$
 *        精确求解任意复杂地形中每个采样格点的**真实溢流水面高程**与**积水深度**，无需反复迭代，
 *        能精准识别场平设计面、基坑底板或施工收方面中的每一个潜在低洼内涝积水盆地；
 *      - 自动执行 8 邻域连通聚类，逐坑统计最低积水点坐标、溢流口高程、最大水深、平均水深、
 *        积水面积及估算蓄水容积，同时自动提取精确水岸边界线段集合供三维视口高亮显示；
 *      - 同步基于 D8 最陡下坡算法与高程拓扑排序计算全区坡面流向场与上游汇水累积量，按汇水权重
 *        均匀抽稀输出代表性 3D 坡面流向箭头，直观揭示全场汇水走廊与分水岭分布。
 *   2. 【任意落水点三维连续径流路径追踪 (`HydrologyAnalyzer::TraceWaterDrop`)】：
 *      - 支持工程师在 3D 视口任意点击落水点，直接查询 `TiledTinSurface` 计算连续地表高程梯度
 *        $\nabla Z = (\partial Z/\partial x, \partial Z/\partial y)$，采用二阶龙格-库塔 (RK2)
 *        沿最陡下降方向步进追踪真实地表水流轨迹，自动识别并报告水流是否落入局部积水洼地或顺利排至场外。
 *   3. 【三维多边形贴地表面积与地形特征精密量测 (`TerrainSpatialMeasurer::MeasurePolygonSurface`)】：
 *      - 给定任意凸/凹闭合多边形与目标三角网，计算真实 3D 贴地斜表面积（用于护坡面积、防渗土工膜
 *        铺设面积、绿化播草面积精准结算）、2D 水平投影面积、贴地空间周长、极值高程与平均坡度。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

// ==============================================================================
// 一、场地水文坡面流向与低洼积水坑分析数据结构
// ==============================================================================

/**
 * @brief 场地水文排水分析配置选项
 */
struct HydrologyAnalysisOptions {
    /**
     * @brief DEM 水文网格采样分辨率（米，<= 0 时自动按测区面积推算至约 50,000 格）
     */
    double grid_step_m = 0.0;

    /**
     * @brief 最大允许水文网格单元总数上限（默认 90,000 格，确保超大型测区仍可在百毫秒级返回）
     */
    uint32_t max_grid_cells = 90000;

    /**
     * @brief 判定为有效积水坑的最小深度阈值（米，默认 0.05m = 5cm，过滤微小测绘噪点）
     */
    double min_pond_depth_m = 0.05;

    /**
     * @brief 判定为有效积水坑的最小投影面积阈值（平方米，默认 2.0 m²）
     */
    double min_pond_area_m2 = 2.0;

    /**
     * @brief 输出至 3D 视口显示的坡面流向箭头最大数量上限（默认 3,500 支，保持视口清晰不杂乱）
     */
    uint32_t max_flow_arrows = 3500;

    /**
     * @brief 可选闭合分析范围多边形（RTC 局部坐标系，支持任意凸/凹多边形）
     */
    std::vector<Vec3d> roi_polygon;

    /**
     * @brief 并行采样线程数（0 表示自动匹配硬件核心数）
     */
    size_t thread_count = 0;
};

/**
 * @brief 单个检测出的低洼积水盆地详细报告
 */
struct PondingBasinInfo {
    uint32_t basin_id = 0;                  ///< 积水坑编号（按蓄水容积从大到小排序，1-based）
    Vec3d lowest_local_pt{};                ///< 坑底最低积水点局部三维坐标
    Vec3d centroid_local_pt{};              ///< 积水区平面形心局部三维坐标（Z 为溢流水面高程）
    double spill_elevation_local_z = 0.0;   ///< 积水坑溢流口局部高程（米）
    double max_depth_m = 0.0;               ///< 坑内最大积水深度（米）
    double avg_depth_m = 0.0;               ///< 坑内平均积水深度（米）
    double area_m2 = 0.0;                   ///< 积水区水平投影面积（平方米）
    double storage_volume_m3 = 0.0;         ///< 积水坑估算最大蓄水容积（立方米）
    uint32_t cell_count = 0;                ///< 组成该积水盆地的网格单元数
};

/**
 * @brief 单支三维坡面流向箭头线段（起点 -> 指向最陡下坡方向的终点）
 */
struct FlowDirectionArrow {
    Vec3d start_pt{};                       ///< 箭头起点局部三维坐标（微抬升防贴地闪烁）
    Vec3d end_pt{};                         ///< 箭头终点局部三维坐标
    double slope_pct = 0.0;                 ///< 局部坡度百分比（%）
    uint32_t flow_accum_cells = 1;          ///< 上游累计汇水网格数（用于着色区分主汇水沟与一般坡面）
};

/**
 * @brief 积水坑水岸轮廓边界线段（用于 3D 视口精确描边任意凹形积水盆地）
 */
struct PondOutlineSegment {
    Vec3d start_pt{};
    Vec3d end_pt{};
};

/**
 * @brief 场地水文排水分析完整报告
 */
struct HydrologyAnalysisReport {
    uint32_t grid_cols = 0;                 ///< 实际采样网格列数
    uint32_t grid_rows = 0;                 ///< 实际采样网格行数
    double effective_grid_step_m = 1.0;     ///< 实际生效的水文网格分辨率（米）
    uint32_t valid_cell_count = 0;          ///< 有效地形采样格点数
    uint32_t ponding_basin_count = 0;       ///< 检测出的有效低洼积水盆地总数
    double total_ponding_area_m2 = 0.0;     ///< 全场总积水风险面积（平方米）
    double total_ponding_volume_m3 = 0.0;   ///< 全场总潜在积水蓄水量（立方米）
    double max_ponding_depth_m = 0.0;       ///< 全场最大单点积水深度（米）
    double mean_slope_pct = 0.0;            ///< 测区平均地面坡度（%）
    double flat_area_ratio_pct = 0.0;       ///< 排水不畅平缓区占比（坡度 < 0.3%，单位 %）
    double elapsed_seconds = 0.0;           ///< 水文分析总耗时（秒）

    std::vector<PondingBasinInfo> ponds;                ///< 积水盆地详细清单（按蓄水量降序）
    std::vector<FlowDirectionArrow> flow_arrows;        ///< 抽稀后的 3D 坡面流向箭头场
    std::vector<PondOutlineSegment> pond_outlines;      ///< 积水区水岸线三维轮廓线段集合
};

// ==============================================================================
// 二、落水点三维连续径流路径追踪数据结构
// ==============================================================================

/**
 * @brief 落水点径流追踪配置选项
 */
struct WaterDropOptions {
    Vec3d start_local_pt{};                 ///< 落水起始点局部坐标（仅需 X/Y，Z 自动贴合三角网）
    double step_length_m = 0.5;             ///< RK2 步进推进步长（米，默认 0.5m）
    uint32_t max_steps = 2000;              ///< 最大追踪步数上限（防无限振荡，默认 2000 步）
    double min_slope_ratio = 1e-4;          ///< 停止追踪的极缓坡度阈值（默认 0.01%）
};

/**
 * @brief 落水点三维径流路径追踪结果
 */
struct WaterDropTraceResult {
    std::vector<Vec3d> path_points;         ///< 沿地表顺坡流淌的完整三维轨迹折点（RTC 局部坐标）
    double total_length_2d_m = 0.0;         ///< 径流水平投影长度（米）
    double total_length_3d_m = 0.0;         ///< 径流真实贴地三维流长（米）
    double total_drop_m = 0.0;              ///< 起点至终点总高程落差（米）
    double avg_slope_pct = 0.0;             ///< 径流平均纵坡（%）
    double max_slope_pct = 0.0;             ///< 径流沿途最大局部坡度（%）
    bool terminated_at_sink = false;        ///< true 表示水流陷入局部封闭洼地/积水坑无法外排
    bool terminated_at_boundary = false;    ///< true 表示水流顺利排出三角网边界
    double elapsed_seconds = 0.0;           ///< 追踪计算耗时（秒）
};

/**
 * @brief 场地水文排水分析与落水径流追踪核心引擎
 */
class GEO_API HydrologyAnalyzer {
public:
    HydrologyAnalyzer() = default;
    ~HydrologyAnalyzer() = default;

    /**
     * @brief 执行全场地 Priority-Flood 精确积水坑检测与 D8 坡面流向汇水分析
     */
    [[nodiscard]] OperationResult AnalyzeSurface(
        const TiledTinSurface& surface,
        const HydrologyAnalysisOptions& options,
        HydrologyAnalysisReport& out_report) const;

    /**
     * @brief 从指定落水点沿三角网连续最陡下坡方向执行 RK2 三维径流轨迹追踪
     */
    [[nodiscard]] OperationResult TraceWaterDrop(
        const TiledTinSurface& surface,
        const WaterDropOptions& options,
        WaterDropTraceResult& out_result) const;
};

// ==============================================================================
// 三、三维多边形贴地表面积与地形特征精密量测引擎
// ==============================================================================

/**
 * @brief 闭合多边形在三角网上的三维贴地精密量测报告
 */
struct SurfaceMeasurementReport {
    double area_2d_m2 = 0.0;                ///< 多边形水平投影面积（平方米）
    double surface_area_3d_m2 = 0.0;        ///< 多边形内三角网真实 3D 贴地斜表面积（平方米）
    double perimeter_2d_m = 0.0;            ///< 多边形水平投影周长（米）
    double perimeter_3d_m = 0.0;            ///< 多边形贴地三维空间周长（米）
    double min_global_z_m = 0.0;            ///< 区域内最低大地高程（米）
    double max_global_z_m = 0.0;            ///< 区域内最高大地高程（米）
    double mean_global_z_m = 0.0;           ///< 区域内面积加权平均大地高程（米）
    double mean_slope_deg = 0.0;            ///< 区域内面积加权平均地面坡度（度）
    double max_slope_deg = 0.0;             ///< 区域内最大局部面片坡度（度）
    uint64_t covered_triangles = 0;         ///< 参与统计的有效三角面片数量
    double elapsed_seconds = 0.0;           ///< 计算耗时（秒）
};

/**
 * @brief 三维贴地精密空间量测核心引擎
 */
class GEO_API TerrainSpatialMeasurer {
public:
    TerrainSpatialMeasurer() = default;
    ~TerrainSpatialMeasurer() = default;

    /**
     * @brief 精确量测任意凸/凹闭合多边形覆盖范围内的 3D 贴地斜表面积、投影面积、贴地周长与高程坡度统计
     */
    [[nodiscard]] OperationResult MeasurePolygonSurface(
        const TiledTinSurface& surface,
        double rtc_origin_z,
        const std::vector<Vec3d>& polygon,
        SurfaceMeasurementReport& out_report) const;
};

}  // namespace geo_kernel

