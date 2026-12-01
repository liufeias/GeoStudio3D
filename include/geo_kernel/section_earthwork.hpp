#pragma once
/**
 * @file section_earthwork.hpp
 * @brief 道路/河道/管沟线性工程“横断面法”高精度土方算量与三维断面线生成引擎
 *
 * 核心工程规范：
 *   1. 【全自动里程桩号与法向断面布设】：
 *      - 输入任意多段线作为中心线（路线中线 / 河道中心线 / 管沟轴线），支持自定义起算里程桩号、
 *        等间距桩号步长（如每 20m 一个桩号），并支持自动加密包含中心线全部转折角点；
 *      - 在转折点自动采用前后切向量角平分法向作为断面方向，消除拐弯处横断面剧烈重叠交叉。
 *   2. 【断面内精确零点求交面积积分】：
 *      - 沿每个桩号横断面在 $[-W_{\text{left}}, +W_{\text{right}}]$ 范围内按设定采样步长同步采集
 *        原地面高程线与目标设计面高程线；
 *      - 当相邻采样点横跨原地面与设计面交点时，自动求解精确交点偏距并独立拆分挖方面积与填方面积，
 *        彻底消除同一断面内挖填抵消误差。
 *   3. 【支持两种国标体积积分公式】：
 *      - `kAverageEndArea`（平均断面法）：$V = \frac{A_1 + A_2}{2} \cdot L$（公路/水利通用审计口径）；
 *      - `kPrismoidal`（棱台体积法）：$V = \frac{A_1 + A_2 + \sqrt{A_1 \cdot A_2}}{3} \cdot L$
 *        （在挖填零过渡段自动收敛为精确棱锥体 $\frac{1}{3} A L$，高精度工程优选）。
 *   4. 【三维断面线输出】：
 *      - 可选输出每个桩号的原地面三维断面折线与设计面三维断面折线，直接叠加渲染至三维视口核查。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

/**
 * @brief 横断面法分段体积积分公式枚举
 */
enum class SectionVolumeMethod : int32_t {
    kAverageEndArea = 0,    ///< 平均断面法: V = 0.5 * (A1 + A2) * L
    kPrismoidal = 1         ///< 棱台体积法: V = (A1 + A2 + sqrt(A1 * A2)) / 3 * L
};

/**
 * @brief 横断面法土方算量配置选项
 */
struct SectionEarthworkOptions {
    /**
     * @brief 工程中心线三维/二维折点序列（RTC 局部坐标系，至少包含 2 个顶点）
     */
    std::vector<Vec3d> alignment_polyline;

    double start_mileage = 0.0;             ///< 起算里程桩号（米，默认 K0+000.000）
    double station_interval = 20.0;         ///< 等间距桩号断面间距（米，默认 20.0m）
    bool include_alignment_vertices = true; ///< 是否在中心线每个转折顶点处自动加桩
    double left_width = 30.0;               ///< 断面左侧采集宽度（米，默认 30.0m）
    double right_width = 30.0;              ///< 断面右侧采集宽度（米，默认 30.0m）
    double sample_step = 1.0;               ///< 单个横断面上的横向高程采样间距（米，默认 1.0m）

    /**
     * @brief 是否采用统一水平设计标高替代第二期三角网
     */
    bool use_uniform_design_elevation = false;
    double design_elevation_local_z = 0.0;

    SectionVolumeMethod volume_method = SectionVolumeMethod::kAverageEndArea;
    bool export_profile_lines = true;       ///< 是否导出每个桩号的三维断面折线供 3D 视口渲染
    size_t thread_count = 0;                ///< 并行线程数（0 自动匹配硬件核心数）
};

/**
 * @brief 单个里程桩号横断面详细算量结果
 */
struct SectionStationDetail {
    uint32_t station_index = 0;             ///< 桩号序号（从 0 开始递增）
    double mileage_m = 0.0;                 ///< 里程桩号数值（米）
    Vec3d center_pos{0.0, 0.0, 0.0};        ///< 断面中心桩点局部三维坐标
    double dir_right_x = 1.0;               ///< 断面右侧单位方向向量 X
    double dir_right_y = 0.0;               ///< 断面右侧单位方向向量 Y
    double center_orig_z = 0.0;             ///< 中桩原地面局部高程（米）
    double center_design_z = 0.0;           ///< 中桩设计面局部高程（米）
    bool center_valid = false;              ///< 中桩点是否位于有效表面内
    double cut_area_m2 = 0.0;               ///< 本断面挖方面积（平方米）
    double fill_area_m2 = 0.0;              ///< 本断面填方面积（平方米）
    double segment_cut_volume_m3 = 0.0;     ///< 前一桩号至本桩号区间的分段挖方量（立方米，首桩为 0）
    double segment_fill_volume_m3 = 0.0;    ///< 前一桩号至本桩号区间的分段填方量（立方米，首桩为 0）
    double valid_width_m = 0.0;             ///< 本断面有效重叠采样总宽度（米）
    std::vector<Vec3d> orig_profile_3d;     ///< 原地面三维横断面线（局部坐标，左→右）
    std::vector<Vec3d> design_profile_3d;   ///< 设计面三维横断面线（局部坐标，左→右）
};

/**
 * @brief 横断面法土方算量完整报告
 */
struct SectionEarthworkReport {
    double cut_volume_m3 = 0.0;             ///< 路线总挖方量（立方米）
    double fill_volume_m3 = 0.0;            ///< 路线总填方量（立方米）
    double net_volume_m3 = 0.0;             ///< 路线净土方量 = 填方 - 挖方（立方米）
    double total_alignment_length_m = 0.0;  ///< 中心线总长度（米）
    uint32_t station_count = 0;             ///< 参与计算的断面桩号总数
    SectionVolumeMethod volume_method = SectionVolumeMethod::kAverageEndArea;
    double elapsed_seconds = 0.0;           ///< 总计算耗时（秒）
    std::vector<SectionStationDetail> stations;  ///< 按里程升序排列的逐桩号断面明细
};

/**
 * @brief 横断面法土方算量核心引擎
 */
class GEO_API SectionEarthworkCalculator {
public:
    SectionEarthworkCalculator() = default;
    ~SectionEarthworkCalculator() = default;

    /**
     * @brief 沿中心线执行横断面法土方算量并生成三维断面线
     */
    [[nodiscard]] OperationResult Compute(
        const TiledTinSurface& period1_original,
        const TiledTinSurface* period2_target,
        const SectionEarthworkOptions& options,
        SectionEarthworkReport& out_report) const;
};

}  // namespace geo_kernel

