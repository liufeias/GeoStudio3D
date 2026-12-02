#pragma once
/**
 * @file strata_earthwork.hpp
 * @brief 企业级多地层土石方分层剥离计量与工程造价核算引擎 (v2.8.0)
 *
 * 土木工程施工结算核心业务背景：
 *   在基坑开挖、道路路堑、矿山剥离与场地平整结算中，单一“总挖方量”无法满足审计与计量计价规范——
 *   表土清表、普通土方、强风化软岩、中风化/微风化爆破坚石的施工定额单价往往相差 5 ~ 10 倍。
 *
 * 核心算法设计（双模混合地层模型 + 严格区间交集积分）：
 *   1. 【从上至下顺序叠置的多地层定义 (`StratumLayerSpec`)】：
 *      支持在同一次计算中自由混用两种地层底界面定义方式：
 *        - **按钻孔地质界面 TIN 曲面 (`surface_tin != nullptr`)**：直接使用实测/插值生成的地质分层
 *          三角网作为该岩土层的底界高程面；
 *        - **按厚度偏移定义 (`use_depth_below_original`)**：
 *          * `thickness_m > 0`：该层厚度为固定厚度（如表土清表 0.30m、粘土层 2.50m、强风化 4.00m）；
 *          * `thickness_m <= 0`：表示最底层无限深基岩/坚石（向下延伸至 $-\infty$，兜底承接全部深挖方量）。
 *   2. 【严格数学区间交集，确保各岩土层挖方量之和与总挖方量 100% 闭合】：
 *      对任意微元 $(x, y)$，令原地面高程为 $Z_0$、设计开挖面高程为 $Z_d$。当 $Z_d < Z_0$ 时，
 *      总开挖高程区间为 $[Z_d, Z_0]$；自顶向下依次推进当前地层顶界 $Z_{\text{top}}$ 与底界 $Z_{\text{bot}}$，
 *      第 $k$ 层在该微元处的精确开挖厚度为：
 *      $$h_k = \max\Big(0,\; \min(Z_0, Z_{\text{top}}) - \max(Z_d, Z_{\text{bot}})\Big)$$
 *      严格保证 $\sum_k h_k \equiv (Z_0 - Z_d)$，杜绝分层之间出现“重算漏算”的工程审计硬伤！
 *   3. 【支持任意凹凸 ROI 边界裁剪、统一平场设计标高模式及分项造价实时核算】。
 */

#include <cstdint>
#include <string>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

/**
 * @brief 单个岩土分层定义（按自上而下地质剖面顺序排列）
 */
struct StratumLayerSpec {
    std::string name;                           ///< 岩土层名称（如“表土剥离”、“一般土方”、“强风化岩”、“坚石爆破”）
    const TiledTinSurface* bottom_tin = nullptr;///< 可选：该地层底界面的实测地质三角网（nullptr 时按厚度定义）
    double thickness_m = 0.0;                   ///< 当 bottom_tin 为空时生效：>0 表示该层厚度（米），<=0 表示无限深底层基岩
    double unit_price_cny = 0.0;                ///< 该岩土层综合挖运单价（元/立方米，用于自动核算分项造价）
};

/**
 * @brief 多地层土石方分层剥离算量配置选项
 */
struct StrataEarthworkOptions {
    /**
     * @brief 采样网格微分步长（米，<= 0 时自动按测区面积推算至约 80,000 采样格，保障精度与毫秒速度兼得）
     */
    double grid_step_m = 1.0;

    /**
     * @brief 是否按统一平场设计标高计算开挖分层（true 时忽略 period2_target）
     */
    bool use_uniform_design_elevation = false;
    double design_elevation_local_z = 0.0;

    /**
     * @brief 可选任意凸/凹闭合算量边界多边形（RTC 局部坐标系）
     */
    std::vector<Vec3d> roi_polygon;

    /**
     * @brief 自上而下排列的岩土分层清单（至少包含 1 个有效分层）
     */
    std::vector<StratumLayerSpec> layers;

    /**
     * @brief 并行线程数（0 表示自动匹配硬件核心数）
     */
    size_t thread_count = 0;
};

/**
 * @brief 单个岩土分层的土石方计量与造价统计结果
 */
struct StratumLayerResult {
    uint32_t layer_index = 0;                   ///< 自上而下层号（0-based）
    std::string name;                           ///< 岩土层名称
    double cut_volume_m3 = 0.0;                 ///< 本岩土层精确挖方体积（立方米）
    double cut_area_m2 = 0.0;                   ///< 发生本层开挖的投影面积（平方米）
    double avg_cut_thickness_m = 0.0;           ///< 开挖区内本层平均开挖厚度（米）
    double max_cut_thickness_m = 0.0;           ///< 本层最大单点开挖厚度（米）
    double volume_ratio_pct = 0.0;              ///< 本层挖方量占总挖方量百分比（0 ~ 100%）
    double unit_price_cny = 0.0;                ///< 综合单价（元/立方米）
    double estimated_cost_cny = 0.0;            ///< 本层估算工程造价（元）
};

/**
 * @brief 多地层土石方分层剥离算量完整报告
 */
struct StrataEarthworkReport {
    double total_cut_volume_m3 = 0.0;           ///< 全部岩土层合计总挖方量（立方米）
    double total_fill_volume_m3 = 0.0;          ///< 同期总填方量（立方米）
    double total_net_volume_m3 = 0.0;           ///< 净土方量（填方 - 挖方，立方米）
    double total_overlap_area_m2 = 0.0;         ///< 有效重叠核算总面积（平方米）
    double total_estimated_cost_cny = 0.0;      ///< 全部开挖岩土层估算总造价（元）
    double effective_grid_step_m = 1.0;         ///< 实际生效的积分微分步长（米）
    uint64_t sampled_cells = 0;                 ///< 有效参与积分的微分网格数
    double elapsed_seconds = 0.0;               ///< 计算总耗时（秒）
    std::vector<StratumLayerResult> layers;     ///< 各岩土分层计量明细数组
};

/**
 * @brief 多地层土石方分层剥离计量核心引擎
 */
class GEO_API StrataEarthworkCalculator {
public:
    StrataEarthworkCalculator() = default;
    ~StrataEarthworkCalculator() = default;

    /**
     * @brief 执行多线程高精度多地层土石方分层剥离计量与造价核算
     */
    [[nodiscard]] OperationResult Compute(
        const TiledTinSurface& period1_original,
        const TiledTinSurface* period2_target,
        const StrataEarthworkOptions& options,
        StrataEarthworkReport& out_report) const;
};

}  // namespace geo_kernel

