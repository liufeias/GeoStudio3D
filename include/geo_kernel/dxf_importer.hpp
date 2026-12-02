#pragma once
/**
 * @file dxf_importer.hpp
 * @brief 企业级 AutoCAD ASCII `.dxf` 矢量图纸无损双向导入引擎 (v2.8.0)
 *
 * 工程实战价值与兼容性设计：
 *   1. 【全主流 CAD 红线图直读（兼容 AutoCAD R12 ~ R2018 / 南方 CASS / 中望 / 浩辰 / Civil 3D）】：
 *      - 原生流式解析 DXF `ENTITIES` 段中的核心测绘与工程矢量图元：
 *        * `POINT`      ：控制点 / 高程点（自动转为系统 `POINT` 高程点实体）；
 *        * `LINE`       ：直线段（自动转为 2 顶点 `PLINE` 或 `3DPOLY`）；
 *        * `LWPOLYLINE` ：轻量二维多段线（完整解析 `group 38` 标高、`group 42` 圆弧凸度 `Bulge` 及闭合标志）；
 *        * `POLYLINE` + `VERTEX` + `SEQEND`：经典 R12 二维与三维多段线（完整区分 `flag & 8` 三维多段线
 *          与 `flag & 1` 闭合多段线，并忽略 `flag & 16/64` 的多面体网格控制顶点）；
 *        * `ARC` / `CIRCLE`：圆弧与整圆（自动按指定弦长步长高精度离散为平滑闭合/开放多段线）。
 *   2. 【智能坐标归化与安全容错】：
 *      - 自动跳过 `BLOCKS` 块定义段内的图元，避免将图块库垃圾图元错误导入主模型空间；
 *      - 若当前工程已锁定全局统一主 RTC 原点，则所有导入的大地坐标自动平移归化至工程 RTC 局部坐标系；
 *        若当前工程尚为空白，则自动依据导入图元中心坐标初始化主 RTC 原点，实现“先导 CAD 红线再导点云”
 *        同样严丝合缝对齐；
 *      - 内置单图元非有限数值过滤、图层白名单过滤、最大实体数安全熔断与极短退化线段清洗。
 */

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

#include "geo_kernel/core_types.hpp"

namespace geo_kernel {

/**
 * @brief 导入后标准化输出的单个 CAD 矢量控制点（完整兼容前端 CadPolylineVertex 结构）
 */
struct DxfImportedVertex {
    double x = 0.0;      ///< 归化后的 RTC 局部东坐标 X（米）
    double y = 0.0;      ///< 归化后的 RTC 局部北坐标 Y（米）
    double z = 0.0;      ///< 归化后的 RTC 局部高程 Z（米）
    double bulge = 0.0;  ///< AutoCAD 多段线圆弧凸度 tan(theta/4)，直线段为 0
};

/**
 * @brief 导入后标准化输出的单个 CAD 矢量实体
 */
struct DxfImportedEntity {
    int32_t kind = 1;                       ///< 0 = POINT (高程点), 1 = PLINE (2D多段线), 2 = 3DPOLY (3D多段线)
    bool closed = false;                    ///< 是否闭合多段线
    double constant_local_z = 0.0;          ///< PLINE 统一局部标高（3DPOLY 为首点局部 Z）
    std::string layer_name;                 ///< 原始 DXF 图层名称（UTF-8）
    std::string display_name;               ///< 推荐展示名称（含图层与序号）
    std::vector<DxfImportedVertex> vertices;///< 归化后的控制点序列
};

/**
 * @brief DXF 矢量导入配置选项
 */
struct DxfImportOptions {
    /**
     * @brief 圆与圆弧离散弦长步长（米，默认 1.0m，最小 0.1m）
     */
    double arc_tessellate_step_m = 1.0;

    /**
     * @brief 是否导入点图元 (POINT)
     */
    bool import_points = true;

    /**
     * @brief 是否导入直线与多段线图元 (LINE / LWPOLYLINE / POLYLINE / ARC / CIRCLE)
     */
    bool import_polylines = true;

    /**
     * @brief 可选图层名称过滤（为空表示导入全部图层；非空时仅导入名称匹配的图层）
     */
    std::string layer_filter;

    /**
     * @brief 单次导入允许的最大有效实体数量安全上限（默认 50,000，防超大地形碎线卡死前端渲染）
     */
    uint32_t max_entities = 50000;
};

/**
 * @brief DXF 矢量导入结果报告
 */
struct DxfImportReport {
    uint64_t file_bytes = 0;                ///< 原始文件字节大小
    uint32_t total_entities_parsed = 0;     ///< 成功导入并归化的有效实体总数
    uint32_t point_count = 0;               ///< 导入的 POINT 高程点实体数量
    uint32_t pline_count = 0;               ///< 导入的 PLINE 二维多段线数量
    uint32_t poly3d_count = 0;              ///< 导入的 3DPOLY 三维多段线数量
    uint32_t skipped_entities = 0;          ///< 因退化、不支持类型、图层过滤或超上限跳过的图元数
    bool truncated_by_limit = false;        ///< 是否触发了 max_entities 安全熔断截断
    RtcTransform rtc_transform;             ///< 本次导入最终使用的工程主 RTC 坐标原点
    BoundingBox3d global_bounds;            ///< 导入图元原始大地坐标包围盒
    BoundingBox3d local_bounds;             ///< 归化后的 RTC 局部坐标包围盒
    double elapsed_seconds = 0.0;           ///< 解析与归化总耗时（秒）
    std::vector<DxfImportedEntity> entities;///< 标准化实体数组
};

/**
 * @brief AutoCAD ASCII `.dxf` 流式解析与导入引擎
 */
class GEO_API DxfImporter {
public:
    DxfImporter() = default;
    ~DxfImporter() = default;

    /**
     * @brief 流式读取 ASCII `.dxf` 文件，提取模型空间矢量图元并归化至统一主 RTC 原点
     *
     * @param input_path 目标 `.dxf` 文件路径
     * @param in_out_master_rtc 输入/输出工程主 RTC 原点（若已初始化则严格复用；若未初始化则由本图元中心自动锁定）
     * @param options 导入过滤与圆弧离散参数
     * @param out_report 输出解析统计与标准化 CAD 实体集合
     * @return 操作执行结果
     */
    [[nodiscard]] OperationResult ImportFile(
        const std::filesystem::path& input_path,
        RtcTransform& in_out_master_rtc,
        const DxfImportOptions& options,
        DxfImportReport& out_report) const;
};

}  // namespace geo_kernel

