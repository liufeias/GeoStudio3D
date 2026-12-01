#pragma once
/**
 * @file verification_analysis.hpp
 * @brief 企业级土方成果三维核验引擎：多期实时高程剖面采样器与填挖高差 3D 热力网格生成器
 *
 * 第三阶段核心核验能力设计目标（对标 TBC / Civil 3D 工程质检闭环）：
 *   1. 【多期任意路径实时高程剖面对比引擎 (`ProfileComparisonSampler`)】：
 *      - 支持工程师在 3D 视口任意拉出一条直线或折线，一次性对工程中已加载的任意多期三角网
 *        （原地面、过程收方面、设计放坡面、缝合地形等）执行毫秒级并行高程采样；
 *      - 自动保留全部折线转折角点，并内置自适应采样步长保护（防止超长测线引发内存或前端渲染过载）；
 *      - 当参与对比的曲面不少于 2 期时，自动沿剖面执行精确零填挖交点剖分，直接计算首两期之间的
 *        剖面挖方面积、剖面填方面积、最大挖深与最大填高，供前端 2D 高分屏剖面窗即时高亮异常飞点。
 *   2. 【填挖高差 3D 红蓝热力网格生成引擎 (`CutFillHeatmapGenerator`)】：
 *      - 支持“两期三角网对比”或“单期原地面至指定统一平场标高”双模式；
 *      - 在重叠区（及可选任意凹凸闭合 ROI 范围线内）多线程并行构建紧凑平滑贴地热力网格，
 *        每个顶点同时携带贴地三维坐标 $(x, y, z)$ 与精确高差标量 $\Delta Z = Z_{\text{设计}} - Z_{\text{原地面}}$
 *        （负值=挖方红色系，正值=填方蓝色系，近零=平衡绿色/白色系）；
 *      - 自动执行**孤立顶点剔除与连续索引压缩**，同时输出全量极值与 5%/95% 分位数色标区间，
 *        防止个别异常飞点冲淡整幅测区的填挖高差色彩层次。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

// ==============================================================================
// 一、多期实时高程剖面对比采样数据结构
// ==============================================================================

/**
 * @brief 参与实时剖面对比采样的单个地形曲面描述项
 */
struct ProfileSurfaceInput {
    int32_t slot_id = 0;                        ///< 工程槽位编号（用于前后端一一映射期数名称与配色）
    const TiledTinSurface* surface = nullptr;   ///< 指向只读三角网曲面的非空指针
    double rtc_origin_z = 0.0;                  ///< 该曲面对应的主 RTC 原点高程偏移（用于换算大地高程 H）
};

/**
 * @brief 实时剖面对比采样配置选项
 */
struct ProfileSampleOptions {
    /**
     * @brief 剖面切线二维/三维折点序列（RTC 局部坐标系，至少包含 2 个不重合顶点）
     */
    std::vector<Vec3d> polyline;

    /**
     * @brief 期望沿切线的平面采样间距（米，默认 0.5m，允许最小 0.05m）
     */
    double sample_step_m = 0.5;

    /**
     * @brief 是否强制保留切线全部转折顶点（确保折线拐点处的地貌突变不被漏采）
     */
    bool include_polyline_vertices = true;

    /**
     * @brief 最大允许采样点数上限（默认 4096 点；若测线过长将自动等比例放宽步长以保障实时响应）
     */
    uint32_t max_samples = 4096;

    /**
     * @brief 并行线程数（0 表示自动匹配硬件核心数）
     */
    size_t thread_count = 0;
};

/**
 * @brief 单个曲面沿剖面线的采样高程序列
 */
struct ProfileSeriesData {
    int32_t slot_id = 0;                        ///< 对应工程槽位编号
    std::vector<double> local_z;                ///< 局部高程序列（越界点为 NaN）
    std::vector<double> global_z;               ///< 大地高程 H 序列（越界点为 NaN）
    std::vector<uint8_t> valid_mask;            ///< 有效标记（1=命中三角网，0=越界无数据）
    uint32_t valid_count = 0;                   ///< 有效命中采样点数
    double min_global_z = 0.0;                  ///< 本期剖面最低大地高程（米）
    double max_global_z = 0.0;                  ///< 本期剖面最高大地高程（米）
};

/**
 * @brief 多期实时剖面对比采样完整报告
 */
struct MultiPeriodProfileReport {
    double total_length_m = 0.0;                ///< 剖面切线平面总长度（米）
    double effective_sample_step_m = 0.5;       ///< 实际生效的采样步长（米）
    uint32_t sample_count = 0;                  ///< 总采样点数
    std::vector<double> distances_m;            ///< 各采样点距起点的累计平面里程（米）
    std::vector<Vec3d> plan_points;             ///< 各采样点局部平面坐标 (x, y, 参考 z)
    std::vector<ProfileSeriesData> series;      ///< 与输入 surfaces 等长的多期高程序列

    // 首两期对比快捷统计（仅当有效曲面数 >= 2 时计算：delta = series[1] - series[0]）
    bool has_pair_comparison = false;
    double pair_cut_area_m2 = 0.0;              ///< 剖面内挖方截面积（平方米）
    double pair_fill_area_m2 = 0.0;             ///< 剖面内填方截面积（平方米）
    double pair_max_cut_depth_m = 0.0;          ///< 剖面内最大挖深（正值，米）
    double pair_max_fill_height_m = 0.0;        ///< 剖面内最大填高（正值，米）
    double elapsed_seconds = 0.0;               ///< 采样总耗时（秒）
};

/**
 * @brief 多期实时高程剖面对比采样器
 */
class GEO_API ProfileComparisonSampler {
public:
    ProfileComparisonSampler() = default;
    ~ProfileComparisonSampler() = default;

    /**
     * @brief 沿指定折线对任意多期三角网执行并行同步高程采样与首两期剖面挖填统计
     */
    [[nodiscard]] OperationResult Sample(
        const std::vector<ProfileSurfaceInput>& surfaces,
        const ProfileSampleOptions& options,
        MultiPeriodProfileReport& out_report) const;
};

// ==============================================================================
// 二、填挖高差 3D 红蓝热力网格数据结构
// ==============================================================================

/**
 * @brief 填挖高差 3D 热力图生成配置选项
 */
struct CutFillHeatmapOptions {
    /**
     * @brief 期望网格采样分辨率（米，<= 0 表示自动按测区跨度推算至约 40,000 格）
     */
    double grid_step_m = 0.0;

    /**
     * @brief 最大允许网格单元数上限（默认 90,000 格 ≈ 18 万三角形；超限时自动等比增大步长防卡顿）
     */
    uint32_t max_grid_cells = 90000;

    /**
     * @brief 零填挖平衡带宽阈值（米，默认 0.05m；|delta_z| <= 此阈值计入零填挖绿色/白色平衡区）
     */
    double zero_band_threshold_m = 0.05;

    /**
     * @brief 相对地表向上的防 Z-Fighting 微抬升偏移（米，默认 0.08m）
     */
    double z_lift_m = 0.08;

    /**
     * @brief 是否按统一平场设计标高生成热力图（true 时忽略 period2_target）
     */
    bool use_uniform_design_elevation = false;
    double design_elevation_local_z = 0.0;

    /**
     * @brief 可选闭合算量边界多边形（RTC 局部坐标系，支持任意凸/凹多边形）
     */
    std::vector<Vec3d> roi_polygon;

    /**
     * @brief 并行计算线程数（0 表示自动匹配硬件核心数）
     */
    size_t thread_count = 0;
};

/**
 * @brief 填挖高差 3D 热力图紧凑网格与统计报告（可直接零转换上传至 WebGL2 / Three.js 显存）
 */
struct CutFillHeatmapMesh {
    uint32_t vertex_count = 0;                  ///< 压缩后的有效热力顶点总数
    uint32_t triangle_count = 0;                ///< 有效热力三角形总数
    uint32_t grid_cols = 0;                     ///< 实际采样网格列数
    uint32_t grid_rows = 0;                     ///< 实际采样网格行数
    double effective_grid_step_m = 1.0;         ///< 实际生效的网格步长（米）
    double min_delta_z_m = 0.0;                 ///< 最小高差（最大挖深为负值，米）
    double max_delta_z_m = 0.0;                 ///< 最大高差（最大填高为正值，米）
    double p05_delta_z_m = 0.0;                 ///< 5% 分位高差（用于抗离群点色标推荐下限）
    double p95_delta_z_m = 0.0;                 ///< 95% 分位高差（用于抗离群点色标推荐上限）
    double mean_delta_z_m = 0.0;                ///< 全部有效顶点平均高差（米）
    double cut_area_m2 = 0.0;                   ///< 挖方区估算面积（平方米）
    double fill_area_m2 = 0.0;                  ///< 填方区估算面积（平方米）
    double zero_area_m2 = 0.0;                  ///< 平衡区估算面积（平方米）
    double elapsed_seconds = 0.0;               ///< 生成总耗时（秒）

    /**
     * @brief 紧凑局部三维坐标数组 [x0, y0, z0, x1, y1, z1, ...]，长度 = vertex_count * 3
     */
    std::vector<float> positions_xyz;

    /**
     * @brief 各顶点对应的填挖高差标量 delta_z = design_z - orig_z，长度 = vertex_count
     */
    std::vector<float> delta_z;

    /**
     * @brief 三角形顶点索引数组 [i0, i1, i2, ...]，长度 = triangle_count * 3
     */
    std::vector<uint32_t> indices;
};

/**
 * @brief 填挖高差 3D 红蓝热力网格生成引擎
 */
class GEO_API CutFillHeatmapGenerator {
public:
    CutFillHeatmapGenerator() = default;
    ~CutFillHeatmapGenerator() = default;

    /**
     * @brief 基于两期三角网（或原地面与平场设计标高）并行构建紧凑 3D 填挖高差热力网格
     */
    [[nodiscard]] OperationResult Generate(
        const TiledTinSurface& period1_original,
        const TiledTinSurface* period2_target,
        const CutFillHeatmapOptions& options,
        CutFillHeatmapMesh& out_mesh) const;
};

}  // namespace geo_kernel

