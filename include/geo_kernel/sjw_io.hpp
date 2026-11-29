#pragma once
/**
 * @file sjw_io.hpp
 * @brief 测绘三角网 `.sjw` 文件双向无损导入导出引擎
 *
 * 文件格式规范（严格兼容南方 CASS / AutoLISP 标准 `.sjw` 文本三角网格式）：
 *   1. 文件由连续的三角形记录块组成，每个三角形占 9 行，依次记录 3 个顶点的三维大地坐标：
 *        - 顶点 1：第 1 行 E (东向 X)、第 2 行 N (北向 Y)、第 3 行 H (高程 Z)
 *        - 顶点 2：第 4 行 E (东向 X)、第 5 行 N (北向 Y)、第 6 行 H (高程 Z)
 *        - 顶点 3：第 7 行 E (东向 X)、第 8 行 N (北向 Y)、第 9 行 H (高程 Z)
 *   2. 文件末尾以独立一行 `nil` 标识结束（解析时兼容大小写与 CRLF/LF 换行符及尾随空行）。
 *
 * 无损双向转换与高性能设计：
 *   - 导入阶段：采用内存映射零拷贝读取 + `FastParseDouble` 无锁数值解析 + 0.01mm 级量化哈希
 *     自动合并相邻三角形共享顶点，完整还原原始三角网全部拓扑边与空间邻接关系，并自动对齐至
 *     工程统一主 RTC 参考原点；
 *   - 导出阶段：采用 1 MB 内存块缓冲直写，以 4 位小数（0.1 mm 测绘级精度）无损还原全部活跃
 *     三角形的大地坐标并输出标准 `nil` 结尾，确保导出的 `.sjw` 可直接被 CASS/CAD 及本程序无损回读。
 */

#include <cstdint>
#include <filesystem>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/dat_parser.hpp"
#include "geo_kernel/tiled_tin.hpp"

namespace geo_kernel {

/**
 * @brief `.sjw` 文件导入统计报告
 */
struct SjwImportStats {
    uint64_t file_bytes = 0;                    ///< 原始文件字节大小
    uint64_t raw_triangles_read = 0;            ///< 文件中读取到的三角形总块数
    uint64_t valid_triangles = 0;               ///< 成功入网的有效非退化三角形数
    uint64_t skipped_degenerate_triangles = 0;  ///< 跳过的零面积/共线退化三角形数
    uint64_t unique_vertices = 0;               ///< 拓扑合并去重后的唯一顶点数
    uint32_t total_tiles = 0;                   ///< 划分的空间渲染与查询瓦片数
    double elapsed_seconds = 0.0;               ///< 导入与构网总耗时（秒）
    BoundingBox3d global_bounds;                ///< 全局大地包围盒
    BoundingBox3d local_bounds;                 ///< 相对工程统一 RTC 原点的局部包围盒
    RtcTransform rtc_transform;                 ///< 本次导入最终采用的统一 RTC 原点
};

/**
 * @brief `.sjw` 文件导出统计报告
 */
struct SjwExportStats {
    uint64_t exported_triangles = 0;            ///< 导出的活跃三角形总数
    uint64_t exported_vertices = 0;             ///< 导出的顶点坐标记录条数 (三角形数 * 3)
    uint64_t bytes_written = 0;                 ///< 写入磁盘的总字节数
    double elapsed_seconds = 0.0;               ///< 导出总耗时（秒）
};

/**
 * @brief `.sjw` 三角网双向无损读写器
 */
class GEO_API SjwFileIo {
public:
    SjwFileIo() = default;
    ~SjwFileIo() = default;

    /**
     * @brief 从 `.sjw` 文件无损导入三角网，并自动归算至工程统一主 RTC 原点
     *
     * @param file_path 目标 `.sjw` 文件完整路径
     * @param master_rtc 输入/输出：若未初始化则由本文件自动锁定全局主 RTC 原点；若已初始化则严格对齐至该原点
     * @param tile_size 输出三角网空间瓦片尺寸（米，默认 128.0）
     * @param out_points 输出去重后的局部坐标顶点集（供八叉树与多期统计统一使用）
     * @param out_tin 输出构建完成的完整拓扑邻接分块三角网
     * @param out_dat_stats 输出兼容多期点云摘要结构的包围盒与统计信息
     * @param out_sjw_stats 输出 `.sjw` 专属导入统计报告
     * @return 操作结果状态
     */
    [[nodiscard]] OperationResult ImportFile(
        const std::filesystem::path& file_path,
        RtcTransform& master_rtc,
        double tile_size,
        std::vector<SurveyPoint>& out_points,
        TiledTinSurface& out_tin,
        DatParseStats& out_dat_stats,
        SjwImportStats& out_sjw_stats) const;

    /**
     * @brief 将内存中的分块三角网无损导出为标准 `.sjw` 文本文件
     *
     * @param file_path 导出目标 `.sjw` 文件完整路径
     * @param tin 待导出的三角网表面
     * @param rtc 该三角网对应的全局主 RTC 坐标原点（用于还原完整 7~8 位大地坐标）
     * @param out_stats 输出导出统计报告
     * @return 操作结果状态
     */
    [[nodiscard]] OperationResult ExportFile(
        const std::filesystem::path& file_path,
        const TiledTinSurface& tin,
        const RtcTransform& rtc,
        SjwExportStats& out_stats) const;
};

}  // namespace geo_kernel

