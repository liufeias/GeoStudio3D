#pragma once
/**
 * @file slope_grading.hpp
 * @brief 向内与向外多级放坡建模、最后一级自动延长至原地面求交（Daylighting）、地形缝合与土方算量引擎
 *
 * 核心工程能力：
 *   1. 双向多级放坡支持（GradingDirection）：
 *      - kOutward（向外放坡）：适用于填方路基、场地平整垫高、高填方边坡与外扩式边坡；
 *      - kInward（向内放坡）：适用于深基坑分级开挖、水库/蓄水池库盆开挖、露天矿坑阶梯边坡，
 *        自动处理凹角内收自相交消解与坑底封底平台。
 *   2. 自动挖填判定与最后一级边坡自动延长至原地面（extend_last_stage_to_terrain）：
 *      - 实际工程中设计平台高程与复杂起伏原地面之间的总高差无法预先手算确定；
 *      - 当 `auto_daylight_to_terrain == true` 且 `extend_last_stage_to_terrain == true` 时：
 *        前 `N - 1` 级严格按各自设定的级高与马道逐级放坡（若中途提前触及原地面则立即二分锁定坡脚）；
 *        到达最后一级（第 `N` 级）时，自动沿最后一级设定的坡比 `1:m` 持续向外/向内延长（直至达到
 *        `max_extension_height` 安全上限），精准追踪并与原地面三角网交汇生成毫米级封闭坡脚线。
 *   3. 三维水密坡体网格构建与原地面无缝缝合：
 *      - 采用规范化等长环表（Canonical Ring Grid）构建 100% 水密、零越界、零退化面片的三维放坡网；
 *      - 可选输出与第一期原地面合并缝合后的完整设计地形，并调用高精度三棱柱叠加引擎统计挖填土方量。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/earthwork_calculator.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

/**
 * @brief 放坡水平延伸方向枚举
 */
enum class GradingDirection : int32_t {
    kOutward = 0,   ///< 向基准多边形外侧放坡（如填方路基、场地垫高、外扩边坡）
    kInward = 1     ///< 向基准多边形内侧放坡（如基坑开挖、水库库盆、矿坑边坡）
};

/**
 * @brief 放坡垂直升降方向枚举
 */
enum class GradingVerticalMode : int32_t {
    kAutoCutFill = 0,   ///< 自动判定：设计面高于原地面则向下放填方坡，低于原地面则向上放挖方坡
    kSlopeDown = -1,    ///< 强制向下放坡（高程递减，如填方边坡或基坑向内开挖）
    kSlopeUp = 1        ///< 强制向上放坡（高程递增，如挖方边坡或堆体向上收分）
};

/**
 * @brief 单级放坡与马道参数配置
 */
struct SlopeStageSpec {
    double stage_height = 8.0;          ///< 本级边坡垂直高差（米；若为最后一级且开启自动延长则作为名义参考值）
    double slope_ratio = 1.5;           ///< 边坡坡比 1:m 中的 m 值（水平宽度 / 垂直高度，如 1.5 表示 1:1.5）
    double berm_width = 2.0;            ///< 本级坡底/坡顶马道（平台）水平宽度（米，0 表示无马道）
    double berm_slope_ratio = 0.0;      ///< 马道排水坡度（垂直高差 / 水平宽度，如 -0.02 表示向外排水 2%）
};

/**
 * @brief 多级放坡整体设计参数
 */
struct MultiStageGradingOptions {
    GradingDirection direction = GradingDirection::kOutward;
    GradingVerticalMode vertical_mode = GradingVerticalMode::kAutoCutFill;

    /**
     * @brief 基准设计轮廓多边形（RTC 局部坐标系，至少 3 个顶点，自动闭合）
     */
    std::vector<Vec3d> base_polygon;
    bool use_uniform_base_elevation = false;
    double base_elevation = 0.0;

    /**
     * @brief 多级边坡参数序列（至少包含 1 级）
     */
    std::vector<SlopeStageSpec> stages;

    /**
     * @brief 是否自动与原地面三角网求交并在坡脚线/开挖边线处终止放坡（Daylighting）
     */
    bool auto_daylight_to_terrain = true;

    /**
     * @brief 是否允许最后一级边坡按其坡比自动无限延伸（受 max_extension_height 安全上限约束）
     *        直至与原地面三角网相交，解决设计面到原地面总高差无法提前手算的问题（默认 true）
     */
    bool extend_last_stage_to_terrain = true;

    /**
     * @brief 最后一级自动延长时的安全最大垂直高差上限（米，默认 500.0m，防止无原地面区域无限延伸）
     */
    double max_extension_height = 500.0;

    /**
     * @brief 向内放坡（kInward）且未触及地形时，是否自动封底生成基坑/库盆底板平面（默认 true）
     */
    bool cap_inward_bottom = true;

    /**
     * @brief 基准轮廓沿边加密采样步长（米，默认 1.5m，越小坡脚线贴合地形越精细）
     */
    double perimeter_sample_step = 1.5;

    /**
     * @brief 输出三角网的空间瓦片尺寸（米，默认 128.0m）
     */
    double output_tile_size = 128.0;
};

/**
 * @brief 多级放坡计算结果与工程量报告
 */
struct MultiStageGradingResult {
    EarthworkReport earthwork;              ///< 放坡区域与原地面之间的精确挖填土方量报告
    std::vector<Vec3d> daylight_polyline;   ///< 提取出的封闭坡脚线/开挖边线三维坐标序列（局部坐标）
    double daylight_perimeter_m = 0.0;      ///< 坡脚线/开挖边线总周长（米）
    double slope_surface_area_m2 = 0.0;     ///< 各级边坡斜面三维展开总面积（平方米）
    double berm_surface_area_m2 = 0.0;      ///< 各级马道平台三维总面积（平方米）
    double base_pad_area_m2 = 0.0;          ///< 基准设计平台/坑底平面面积（平方米）
    uint32_t actual_stages_used = 0;        ///< 实际参与放坡的最大级数
    bool daylight_converged = false;        ///< 是否全部轮廓断面均成功与原地面相交闭合
    double elapsed_seconds = 0.0;           ///< 放坡建模与算量总耗时（秒）
};

/**
 * @brief 多级放坡三维建模与地形缝合核心引擎
 */
class GEO_API SlopeGradingEngine {
public:
    SlopeGradingEngine() = default;
    ~SlopeGradingEngine() = default;

    /**
     * @brief 执行多级放坡建模、坡脚线求交提取、原地面缝合及放坡土方算量
     */
    [[nodiscard]] OperationResult GenerateMultiStageGrading(
        const TiledTinSurface& original_terrain,
        const MultiStageGradingOptions& options,
        TiledTinSurface& out_grading_surface,
        TiledTinSurface* out_merged_terrain,
        MultiStageGradingResult& out_result) const;
};

}  // namespace geo_kernel

