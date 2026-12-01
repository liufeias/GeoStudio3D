#pragma once
/**
 * @file grid_earthwork.hpp
 * @brief 企业级测绘土方“方格网法”高精度算量与零填挖分界线追踪引擎
 *
 * 核心工程规范与高性能设计：
 *   1. 【完全兼容国内基建/房建测绘算量规范】：
 *      - 支持“两期三角网对比”或“单期原地面至指定统一平场标高”两种算量模式；
 *      - 支持自定义方格边长（如 5m / 10m / 20m）、自定义基准原点及**任意旋转方位角**（贴合建筑主轴线）；
 *      - 逐格输出标准工程明细：行列编号 (row, col)、四角点三维坐标、原地面高程、设计高程、
 *        施工高度（填挖高差）、单格挖方量、单格填方量及面积统计，直接满足甲方/审计复核需求。
 *   2. 【对角线无关的对称四三棱柱精确积分 + 零填挖线追踪】：
 *      - 完整方格采用“中心均高四三棱柱剖分法”：四角点同号时数学上严格等价于国标四方棱柱公式
 *        $V = A \cdot (\Delta h_0 + \Delta h_1 + \Delta h_2 + \Delta h_3) / 4$，跨零填挖分界线时自动沿
 *        $\Delta h = 0$ 精确切分纯挖方与纯填方子棱柱，且完全消除传统单对角线切分带来的方向偏差；
 *      - 同步运行 Marching Squares 等值线追踪算法，精确提取全部**零填挖分界线段**（含鞍点消歧），
 *        直接输出供三维视口高亮显示与后续 DXF 出图使用。
 *   3. 【任意凹凸 ROI 范围线裁剪与 4 倍角点查询缓存】：
 *      - 先在多线程下一次性计算 $(N_{\text{col}}+1) \times (N_{\text{row}}+1)$ 共享角点高程矩阵，
 *        相较逐格重复查询减少约 75% 的三角网定位开销；
 *      - 对被任意凹凸 ROI 边界切割的残缺边缘方格，自动升级为 4×4 自适应子网格微分积分，
 *        兼顾 L 形/C 形/环形复杂场地边界精度与绝对拓扑稳定性。
 */

#include <cstdint>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

/**
 * @brief 方格网法土方算量配置选项
 */
struct GridEarthworkOptions {
    /**
     * @brief 方格网单元格边长（米，默认 10.0m，允许范围 [0.5, 500.0]）
     */
    double cell_size = 10.0;

    /**
     * @brief 方格网逆时针旋转方位角（度，0° 表示正东/正北轴向对齐）
     */
    double rotation_deg = 0.0;

    /**
     * @brief 是否采用用户自定义方格网起算原点（false 则自动按重叠区域包围盒左下角对齐）
     */
    bool use_custom_origin = false;
    double origin_local_x = 0.0;
    double origin_local_y = 0.0;

    /**
     * @brief 是否以统一水平设计标高作为目标面（true 时忽略 period2_target，直接按平场标高算量）
     */
    bool use_uniform_design_elevation = false;
    double design_elevation_local_z = 0.0;

    /**
     * @brief 可选闭合算量边界多边形（RTC 局部坐标系，空表示计算全部有效重叠区）
     */
    std::vector<Vec3d> roi_polygon;

    /**
     * @brief 并行计算线程数（0 表示自动匹配硬件逻辑核心数）
     */
    size_t thread_count = 0;

    /**
     * @brief 是否在结果中保留全部有效方格逐格明细（默认 true；超大网格可关闭以节省传输开销）
     */
    bool export_cell_details = true;

    /**
     * @brief 是否追踪并输出零填挖分界线段（默认 true）
     */
    bool export_zero_contours = true;
};

/**
 * @brief 单个有效方格网单元格的工程明细记录（按行优先递增编号）
 *
 * 角点顺序（逆时针 CCW）：
 *   - 索引 0：左下角 (col,     row)
 *   - 索引 1：右下角 (col + 1, row)
 *   - 索引 2：右上角 (col + 1, row + 1)
 *   - 索引 3：左上角 (col,     row + 1)
 */
struct GridCellDetail {
    int32_t col = 0;                        ///< 列索引（沿方格 X 轴方向）
    int32_t row = 0;                        ///< 行索引（沿方格 Y 轴方向）
    double center_local_x = 0.0;            ///< 方格几何中心局部 X 坐标（米）
    double center_local_y = 0.0;            ///< 方格几何中心局部 Y 坐标（米）
    double corner_x[4]{0.0, 0.0, 0.0, 0.0}; ///< 四角点局部 X 坐标
    double corner_y[4]{0.0, 0.0, 0.0, 0.0}; ///< 四角点局部 Y 坐标
    double orig_z[4]{0.0, 0.0, 0.0, 0.0};   ///< 四角点原地面局部高程
    double design_z[4]{0.0, 0.0, 0.0, 0.0}; ///< 四角点设计面/第二期局部高程
    double delta_z[4]{0.0, 0.0, 0.0, 0.0};  ///< 四角点施工高差 (design_z - orig_z，正填负挖)
    uint8_t valid_corner_mask = 0;          ///< 四角点有效位掩码 (bit0..3 分别对应角点 0..3)
    bool is_partial_cell = false;           ///< 是否为被 ROI 或地表边界裁剪的残缺边缘方格
    double cut_volume_m3 = 0.0;             ///< 本格挖方量（立方米，正值）
    double fill_volume_m3 = 0.0;            ///< 本格填方量（立方米，正值）
    double cut_area_m2 = 0.0;               ///< 本格挖方面积（平方米）
    double fill_area_m2 = 0.0;              ///< 本格填方面积（平方米）
};

/**
 * @brief 零填挖分界线单条三维线段（两端点均精确位于原地面与设计面交线上）
 */
struct ZeroContourSegment {
    Vec3d start_pt{0.0, 0.0, 0.0};
    Vec3d end_pt{0.0, 0.0, 0.0};
};

/**
 * @brief 方格网法土方算量完整报告
 */
struct GridEarthworkReport {
    double cut_volume_m3 = 0.0;             ///< 总挖方量（立方米，正值）
    double fill_volume_m3 = 0.0;            ///< 总填方量（立方米，正值）
    double net_volume_m3 = 0.0;             ///< 净土方量 = 填方量 - 挖方量（立方米）
    double total_area_m2 = 0.0;             ///< 有效参与算量的总平面投影面积（平方米）
    double cut_area_m2 = 0.0;               ///< 挖方区总面积（平方米）
    double fill_area_m2 = 0.0;              ///< 填方区总面积（平方米）
    double zero_area_m2 = 0.0;              ///< 零填挖平衡区面积（平方米）
    double max_cut_depth_m = 0.0;           ///< 最大挖深（正值，米）
    double max_fill_height_m = 0.0;         ///< 最大填高（正值，米）
    double cell_size = 10.0;                ///< 实际采用的方格边长（米）
    double rotation_deg = 0.0;              ///< 实际采用的方格旋转角（度）
    double origin_local_x = 0.0;            ///< 实际采用的起算原点局部 X（米）
    double origin_local_y = 0.0;            ///< 实际采用的起算原点局部 Y（米）
    uint32_t grid_cols = 0;                 ///< 方格网总列数
    uint32_t grid_rows = 0;                 ///< 方格网总行数
    uint32_t valid_cell_count = 0;          ///< 有效参与积分的方格总数（含完整格与残缺格）
    uint32_t full_cell_count = 0;           ///< 四角点完整有效的标准方格数
    uint32_t partial_cell_count = 0;        ///< 边缘残缺方格数
    double elapsed_seconds = 0.0;           ///< 计算总耗时（秒）
    std::vector<GridCellDetail> cells;      ///< 逐格工程明细列表
    std::vector<ZeroContourSegment> zero_contours;  ///< 零填挖等值线三维线段集合
};

/**
 * @brief 方格网法高精度土方算量核心引擎
 */
class GEO_API GridEarthworkCalculator {
public:
    GridEarthworkCalculator() = default;
    ~GridEarthworkCalculator() = default;

    /**
     * @brief 执行方格网法土方算量与零填挖线追踪
     *
     * @param period1_original 第一期原始地面三角网（必须有效）
     * @param period2_target 第二期设计/竣工三角网（当 use_uniform_design_elevation == true 时可传 nullptr）
     * @param options 方格网算量配置选项
     * @param out_report 输出完整算量报告、逐格明细及零填挖分界线段
     * @return 操作结果状态
     */
    [[nodiscard]] OperationResult Compute(
        const TiledTinSurface& period1_original,
        const TiledTinSurface* period2_target,
        const GridEarthworkOptions& options,
        GridEarthworkReport& out_report) const;
};

}  // namespace geo_kernel

