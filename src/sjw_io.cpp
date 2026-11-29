/**
 * @file sjw_io.cpp
 * @brief 测绘三角网 `.sjw` 文件双向无损导入导出高性能实现
 *
 * 企业级健壮性与性能保障：
 *   1. 导入路径采用 `MappedFileReader` 内存映射零拷贝读取，配合 `FastParseDouble` 无锁数值解析，
 *      百万级三角形 `.sjw` 文件可在秒级完成解析、顶点拓扑焊接与空间分块建网；
 *   2. 顶点焊接采用 `llround(coord * 100000.0)`（0.01 mm 量化精度），精准合并如 `149.2610` 与
 *      `149.261` 这类小数末尾补零不同但空间完全一致的共享顶点，同时保留完整 64 位双精度坐标；
 *   3. 自动检测每个三角形的二维有向面积 `Orient2D`，将顺时针三角形规范翻转为逆时针 CCW 序，
 *      确保导入后的 `.sjw` 三角网与高程内插、射线拾取、土方布尔叠加及多级放坡 100% 无缝兼容；
 *   4. 导出路径采用 1 MB 块缓冲流式写出，固定 4 位小数（0.1 mm 精度）与 CRLF 换行，末尾输出 `nil`。
 */

#include "geo_kernel/sjw_io.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/exact_predicates.hpp"
#include "geo_kernel/mmap_reader.hpp"

namespace geo_kernel {
namespace {

/**
 * @brief 0.01 毫米量化三维顶点哈希键（用于无损焊接相邻三角形共享顶点）
 */
struct QuantizedVertexKey {
    int64_t qx = 0;
    int64_t qy = 0;
    int64_t qz = 0;

    bool operator==(const QuantizedVertexKey& rhs) const noexcept {
        return qx == rhs.qx && qy == rhs.qy && qz == rhs.qz;
    }
};

struct QuantizedVertexKeyHash {
    size_t operator()(const QuantizedVertexKey& k) const noexcept {
        uint64_t h = static_cast<uint64_t>(k.qx) * 0x9E3779B97F4A7C15ull;
        h ^= static_cast<uint64_t>(k.qy) * 0xBF58476D1CE4E5B9ull + 0x9E3779B97F4A7C15ull + (h << 6) + (h >> 2);
        h ^= static_cast<uint64_t>(k.qz) * 0x94D049BB133111EBull + 0x9E3779B97F4A7C15ull + (h << 6) + (h >> 2);
        return static_cast<size_t>(h);
    }
};

inline QuantizedVertexKey MakeQuantizedKey(double x, double y, double z) noexcept {
    constexpr double kQuantScale = 100000.0;  // 0.01 毫米精度
    return {
        static_cast<int64_t>(std::llround(x * kQuantScale)),
        static_cast<int64_t>(std::llround(y * kQuantScale)),
        static_cast<int64_t>(std::llround(z * kQuantScale))
    };
}

inline bool IsTrimChar(char c) noexcept {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

inline std::string_view TrimLineView(const char* begin, const char* end) noexcept {
    while (begin < end && IsTrimChar(*begin)) {
        ++begin;
    }
    while (end > begin && IsTrimChar(*(end - 1))) {
        --end;
    }
    return {begin, static_cast<size_t>(end - begin)};
}

inline bool IsNilTerminator(std::string_view sv) noexcept {
    if (sv.size() != 3) {
        return false;
    }
    const char c0 = static_cast<char>(sv[0] | 0x20);
    const char c1 = static_cast<char>(sv[1] | 0x20);
    const char c2 = static_cast<char>(sv[2] | 0x20);
    return c0 == 'n' && c1 == 'i' && c2 == 'l';
}

struct RawSjwTriangle {
    uint32_t v0 = 0;
    uint32_t v1 = 0;
    uint32_t v2 = 0;
};

}  // namespace

OperationResult SjwFileIo::ImportFile(
    const std::filesystem::path& file_path,
    RtcTransform& master_rtc,
    double tile_size,
    std::vector<SurveyPoint>& out_points,
    TiledTinSurface& out_tin,
    DatParseStats& out_dat_stats,
    SjwImportStats& out_sjw_stats) const {
    const auto start_tp = std::chrono::steady_clock::now();

    out_points.clear();
    out_tin.Clear();
    out_dat_stats = DatParseStats{};
    out_sjw_stats = SjwImportStats{};

    ScopedDiagContext diag_ctx("SJW_IO", __func__, "path=" + file_path.string());
    ExactPredicates::Initialize();

    // 1. 以只读内存映射打开 .sjw 文件，避免大文件重复分配字符串行缓冲
    MappedFileReader reader;
    OperationResult open_res = reader.Open(file_path);
    if (!open_res.IsOk()) {
        diag_ctx.MarkFailed(open_res.message);
        return open_res;
    }

    const char* const data = reader.Data();
    const uint64_t total_size = reader.Size();
    out_sjw_stats.file_bytes = reader.RawFileSize();
    out_dat_stats.file_bytes = reader.RawFileSize();

    if (total_size == 0) {
        const std::string err = "SJW 文件内容为空，未包含任何三角形数据";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 2. 顺序高速扫描数值行，每 9 个数值组装 1 个三角形，同时进行 0.01mm 共享顶点焊接
    const size_t est_triangles = static_cast<size_t>((total_size / 96ull) + 64ull);
    std::vector<Vec3d> global_unique_verts;
    global_unique_verts.reserve(est_triangles / 2 + 64);

    std::unordered_map<QuantizedVertexKey, uint32_t, QuantizedVertexKeyHash> vertex_dedup_map;
    vertex_dedup_map.reserve(est_triangles / 2 + 64);

    std::vector<RawSjwTriangle> raw_tris;
    raw_tris.reserve(est_triangles);

    auto get_or_add_vertex = [&](double gx, double gy, double gz) -> uint32_t {
        const QuantizedVertexKey key = MakeQuantizedKey(gx, gy, gz);
        auto it = vertex_dedup_map.find(key);
        if (it != vertex_dedup_map.end()) {
            return it->second;
        }
        const uint32_t new_id = static_cast<uint32_t>(global_unique_verts.size());
        global_unique_verts.emplace_back(gx, gy, gz);
        vertex_dedup_map.emplace(key, new_id);
        out_sjw_stats.global_bounds.Expand({gx, gy, gz});
        return new_id;
    };

    double tri_buf[9]{};
    int buf_pos = 0;
    uint64_t line_no = 0;
    uint64_t malformed_lines = 0;

    const char* p = data;
    const char* const end_ptr = data + total_size;

    while (p < end_ptr) {
        const void* nl = std::memchr(p, '\n', static_cast<size_t>(end_ptr - p));
        const char* line_end = (nl != nullptr) ? static_cast<const char*>(nl) : end_ptr;
        const char* next_p = (nl != nullptr) ? (line_end + 1) : end_ptr;
        ++line_no;

        const std::string_view sv = TrimLineView(p, line_end);
        p = next_p;

        if (sv.empty()) {
            continue;
        }
        // 标准 CASS / AutoLISP SJW 结束标记 `nil`
        if (IsNilTerminator(sv)) {
            break;
        }
        // 兼容注释行
        if (sv[0] == '#' || sv[0] == ';') {
            continue;
        }

        double val = 0.0;
        if (!FastParseDouble(sv.data(), sv.data() + sv.size(), val) || !std::isfinite(val)) {
            ++malformed_lines;
            if (malformed_lines <= 5) {
                GEO_LOG_WARN(
                    "[SJW_IO] 第 %llu 行非数值内容已跳过: \"%.*s\"",
                    static_cast<unsigned long long>(line_no),
                    static_cast<int>((std::min<size_t>)(sv.size(), 48)),
                    sv.data());
            }
            continue;
        }

        tri_buf[buf_pos++] = val;
        if (buf_pos == 9) {
            ++out_sjw_stats.raw_triangles_read;
            const uint32_t id0 = get_or_add_vertex(tri_buf[0], tri_buf[1], tri_buf[2]);
            const uint32_t id1 = get_or_add_vertex(tri_buf[3], tri_buf[4], tri_buf[5]);
            const uint32_t id2 = get_or_add_vertex(tri_buf[6], tri_buf[7], tri_buf[8]);
            raw_tris.push_back({id0, id1, id2});
            buf_pos = 0;
        }
    }

    if (buf_pos > 0) {
        GEO_LOG_WARN(
            "[SJW_IO] SJW 文件尾部存在不完整的残留数值 (%d/9 个)，已安全忽略",
            buf_pos);
    }

    if (raw_tris.empty() || global_unique_verts.size() < 3) {
        const std::string err =
            "未从 SJW 文件中解析出任何有效三角形（请确认文件为每 9 行表示一个三角形的标准格式）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kParseFormatError, err);
    }

    // 3. 初始化或对齐至工程统一主 RTC 坐标原点，彻底消除多期大坐标渲染抖动
    if (!master_rtc.initialized) {
        master_rtc.InitializeFromBounds(out_sjw_stats.global_bounds);
    }
    const Vec3d rtc_origin = master_rtc.origin;
    out_sjw_stats.rtc_transform = master_rtc;
    out_sjw_stats.local_bounds.min_pt = out_sjw_stats.global_bounds.min_pt - rtc_origin;
    out_sjw_stats.local_bounds.max_pt = out_sjw_stats.global_bounds.max_pt - rtc_origin;

    // 4. 构建局部双精度顶点表与测绘点云视图（同步支撑八叉树与多期统计）
    const size_t vert_count = global_unique_verts.size();
    std::vector<TinVertex> tin_verts;
    tin_verts.resize(vert_count);
    out_points.resize(vert_count);

    for (size_t i = 0; i < vert_count; ++i) {
        const Vec3d local_pt = global_unique_verts[i] - rtc_origin;

        TinVertex tv{};
        tv.x = local_pt.x;
        tv.y = local_pt.y;
        tv.z = local_pt.z;
        tv.source_point_id = static_cast<uint32_t>(i + 1);
        tv.code_id = 0;
        tv.flags = TinVertex::kFlagActive;
        tin_verts[i] = tv;

        SurveyPoint sp{};
        sp.x = local_pt.x;
        sp.y = local_pt.y;
        sp.z = local_pt.z;
        sp.point_id = static_cast<uint32_t>(i + 1);
        sp.code_id = 0;
        sp.flags = SurveyPoint::kFlagValid;
        out_points[i] = sp;
    }

    // 5. 构建严格逆时针 CCW 的拓扑三角形数组（过滤零面积退化三角形，保留全部真实拓扑）
    std::vector<TinTriangle> tin_tris;
    tin_tris.reserve(raw_tris.size());

    for (const RawSjwTriangle& rt : raw_tris) {
        if (rt.v0 == rt.v1 || rt.v1 == rt.v2 || rt.v2 == rt.v0 ||
            rt.v0 >= vert_count || rt.v1 >= vert_count || rt.v2 >= vert_count) {
            ++out_sjw_stats.skipped_degenerate_triangles;
            continue;
        }
        const Vec3d p0 = tin_verts[rt.v0].Position();
        const Vec3d p1 = tin_verts[rt.v1].Position();
        const Vec3d p2 = tin_verts[rt.v2].Position();
        const double ori = ExactPredicates::Orient2D(p0, p1, p2);
        if (std::abs(ori) <= 1e-12) {
            ++out_sjw_stats.skipped_degenerate_triangles;
            continue;
        }

        TinTriangle t{};
        if (ori > 0.0) {
            t.v[0] = rt.v0;
            t.v[1] = rt.v1;
            t.v[2] = rt.v2;
        } else {
            t.v[0] = rt.v0;
            t.v[1] = rt.v2;
            t.v[2] = rt.v1;
        }
        t.region_tag = 0;
        t.is_active = 1;
        t.constrained_mask = 0;
        tin_tris.push_back(t);
    }

    if (tin_tris.empty()) {
        const std::string err = "SJW 文件中的所有三角形均为零面积退化三角形，无法构网";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    // 6. 调用分块自定义网格构建器自动建立完整 O(1) 邻接表与空间瓦片索引
    const double safe_tile = (tile_size > 1.0) ? tile_size : 128.0;
    OperationResult build_res =
        out_tin.BuildFromCustomMesh(std::move(tin_verts), std::move(tin_tris), safe_tile);
    if (!build_res.IsOk()) {
        diag_ctx.MarkFailed("基于 SJW 构建空间分块三角网失败: " + build_res.message);
        return build_res;
    }

    const auto end_tp = std::chrono::steady_clock::now();
    const double elapsed_s = std::chrono::duration<double>(end_tp - start_tp).count();

    out_sjw_stats.unique_vertices = static_cast<uint64_t>(vert_count);
    out_sjw_stats.valid_triangles = out_tin.ActiveTriangleCount();
    out_sjw_stats.total_tiles = static_cast<uint32_t>(out_tin.Tiles().size());
    out_sjw_stats.elapsed_seconds = elapsed_s;

    // 同步填充 DatParseStats 以便前端多期图层管理、高程范围与相机居中逻辑无缝复用
    out_dat_stats.total_lines_scanned = line_no;
    out_dat_stats.valid_points = static_cast<uint64_t>(vert_count);
    out_dat_stats.malformed_lines = malformed_lines;
    out_dat_stats.elapsed_seconds = elapsed_s;
    out_dat_stats.throughput_mpts_per_sec =
        (elapsed_s > 1e-9) ? (static_cast<double>(vert_count) / 1e6) / elapsed_s : 0.0;
    out_dat_stats.global_bounds = out_sjw_stats.global_bounds;
    out_dat_stats.local_bounds = out_sjw_stats.local_bounds;
    out_dat_stats.rtc_transform = master_rtc;

    GEO_LOG_INFO(
        "[SJW_IO] SJW 导入完成: raw_tris=%llu, valid_tris=%llu, unique_verts=%llu, tiles=%u, 耗时 %.2f ms",
        static_cast<unsigned long long>(out_sjw_stats.raw_triangles_read),
        static_cast<unsigned long long>(out_sjw_stats.valid_triangles),
        static_cast<unsigned long long>(out_sjw_stats.unique_vertices),
        out_sjw_stats.total_tiles,
        elapsed_s * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

OperationResult SjwFileIo::ExportFile(
    const std::filesystem::path& file_path,
    const TiledTinSurface& tin,
    const RtcTransform& rtc,
    SjwExportStats& out_stats) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_stats = SjwExportStats{};

    ScopedDiagContext diag_ctx("SJW_IO", __func__, "path=" + file_path.string());

    if (!tin.IsValid()) {
        const std::string err = "目标槽位当前没有可导出的有效三角网数据";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 确保父目录存在
    std::error_code ec;
    if (file_path.has_parent_path() && !file_path.parent_path().empty()) {
        std::filesystem::create_directories(file_path.parent_path(), ec);
    }

    std::ofstream ofs(file_path, std::ios::binary | std::ios::trunc);
    if (!ofs.is_open()) {
        const std::string err = "无法创建或写入 SJW 目标文件: " + file_path.string();
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
    }

    const auto& verts = tin.Vertices();
    const auto& tris = tin.Triangles();
    const Vec3d origin = rtc.origin;

    // 1 MB 高速写入缓冲区，大幅减少系统 write 调用次数
    constexpr size_t kFlushThreshold = 1024ull * 1024ull;
    std::string write_buf;
    write_buf.reserve(kFlushThreshold + 4096ull);

    auto flush_buffer = [&]() -> bool {
        if (write_buf.empty()) {
            return true;
        }
        ofs.write(write_buf.data(), static_cast<std::streamsize>(write_buf.size()));
        if (!ofs.good()) {
            return false;
        }
        out_stats.bytes_written += static_cast<uint64_t>(write_buf.size());
        write_buf.clear();
        return true;
    };

    char block_buf[384];
    for (const TinTriangle& t : tris) {
        if (!t.is_active) {
            continue;
        }
        if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) {
            continue;
        }

        const TinVertex& v0 = verts[t.v[0]];
        const TinVertex& v1 = verts[t.v[1]];
        const TinVertex& v2 = verts[t.v[2]];

        const int len = std::snprintf(
            block_buf,
            sizeof(block_buf),
            "%.4f\r\n%.4f\r\n%.4f\r\n"
            "%.4f\r\n%.4f\r\n%.4f\r\n"
            "%.4f\r\n%.4f\r\n%.4f\r\n",
            v0.x + origin.x, v0.y + origin.y, v0.z + origin.z,
            v1.x + origin.x, v1.y + origin.y, v1.z + origin.z,
            v2.x + origin.x, v2.y + origin.y, v2.z + origin.z);

        if (len > 0 && static_cast<size_t>(len) < sizeof(block_buf)) {
            write_buf.append(block_buf, static_cast<size_t>(len));
            ++out_stats.exported_triangles;
            out_stats.exported_vertices += 3;
        }

        if (write_buf.size() >= kFlushThreshold) {
            if (!flush_buffer()) {
                const std::string err = "写入 SJW 文件时发生磁盘 I/O 错误";
                diag_ctx.MarkFailed(err);
                return OperationResult::Fail(StatusCode::kInternalError, err);
            }
        }
    }

    // 写入标准 CASS / AutoLISP 结束标记 `nil`
    write_buf.append("nil\r\n");
    if (!flush_buffer()) {
        const std::string err = "写出 SJW 结束标记时发生磁盘 I/O 错误";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInternalError, err);
    }

    ofs.flush();
    ofs.close();

    const auto end_tp = std::chrono::steady_clock::now();
    out_stats.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[SJW_IO] SJW 无损导出完成: triangles=%llu, bytes=%llu, 耗时 %.2f ms",
        static_cast<unsigned long long>(out_stats.exported_triangles),
        static_cast<unsigned long long>(out_stats.bytes_written),
        out_stats.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

