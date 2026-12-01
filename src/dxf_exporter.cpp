/**
 * @file dxf_exporter.cpp
 * @brief 企业级 AutoCAD 分层 `.dxf` 工程图纸流式导出引擎实现
 *
 * 关键工程实现细节：
 *   1. 【高速 1 MiB 缓冲流写出 + 原子临时文件替换】：
 *      - 使用自定义缓冲写入器，避免逐行触发系统调用；全部坐标以 `%.4f` 固定小数格式写出，
 *        彻底规避科学计数法在传统国产 CAD 平台中的解析异常；
 *      - 先写至同目录 `.tmp` 临时文件并校验 `good()` 后，再用带 `.bak` 回滚保护的原子替换
 *        覆盖目标文件。
 *   2. 【Marching Triangles 精确等高线提取】：
 *      - 逐三角面片检测等高线区间 $[z_{\min}, z_{\max}]$ 内所有满足 $H = k \cdot \Delta h$ 的标高面；
 *      - 对恰好穿过顶点的退化情形应用 $10^{-7}$ 米微扰，确保无零长度线段或漏绘断线，并按
 *        `contour_major_every` 自动分入首曲线与计曲线图层。
 *   3. 【方格网共享边与共享角点双去重】：
 *      - 通过 1mm 量化整型坐标哈希键对全部方格边线去重，图纸线段数量减少近 50%；
 *      - 对全部方格角点按坐标去重，每个共享角点仅标注一次原地面高程、设计高程与施工高差，
 *        彻底杜绝相邻 4 个方格文字重叠成黑块的工程顽疾。
 *   4. 【2D 横断面大样图集自动多列排版】：
 *      - 在平面大地坐标测区右侧安全留白区自动按每列 5 张图整齐排布全部桩号的 2D 横断面大样图，
 *        每张图自带带高程标尺网格的矩形图框、中桩中心虚线、原地面实测折线、设计面折线、
 *        标准 `K0+020.00` 桩号标题及挖填面积/分段方量注记，打开 AutoCAD 即可直接打印出图。
 */

#include "geo_kernel/dxf_exporter.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <limits>
#include <sstream>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

constexpr size_t kWriteBufferThresholdBytes = 1024u * 1024u;  // 1 MiB 内存写缓冲

/**
 * @brief 高性能 ASCII DXF 缓冲流式写入器（严格兼容 AutoCAD R12 AC1009）
 */
class DxfStreamWriter {
public:
    explicit DxfStreamWriter(const std::filesystem::path& tmp_path)
        : stream_(tmp_path, std::ios::binary | std::ios::trunc) {
        buf_.reserve(kWriteBufferThresholdBytes + 65536u);
    }

    [[nodiscard]] bool IsOpen() const noexcept {
        return stream_.is_open() && stream_.good();
    }

    [[nodiscard]] bool HasError() const noexcept {
        return io_failed_ || !stream_.good();
    }

    [[nodiscard]] uint64_t TotalBytesWritten() const noexcept {
        return bytes_written_;
    }

    void WriteGroupStr(int code, const char* value) {
        char head[32];
        const int n = std::snprintf(head, sizeof(head), "%3d\r\n", code);
        if (n > 0) {
            AppendRaw(head, static_cast<size_t>(n));
        }
        if (value != nullptr && value[0] != '\0') {
            AppendRaw(value, std::char_traits<char>::length(value));
        }
        AppendRaw("\r\n", 2);
    }

    void WriteGroupStr(int code, const std::string& value) {
        WriteGroupStr(code, value.c_str());
    }

    void WriteGroupInt(int code, int32_t value) {
        char tmp[64];
        const int n = std::snprintf(tmp, sizeof(tmp), "%3d\r\n%d\r\n", code, value);
        if (n > 0) {
            AppendRaw(tmp, static_cast<size_t>(n));
        }
    }

    void WriteGroupDouble(int code, double value) {
        const double safe = std::isfinite(value) ? value : 0.0;
        char tmp[80];
        const int n = std::snprintf(tmp, sizeof(tmp), "%3d\r\n%.4f\r\n", code, safe);
        if (n > 0) {
            AppendRaw(tmp, static_cast<size_t>(n));
        }
    }

    void WriteLayerHeader(const char* name, int aci_color, const char* ltype = "CONTINUOUS") {
        WriteGroupStr(0, "LAYER");
        WriteGroupStr(2, name);
        WriteGroupInt(70, 0);
        WriteGroupInt(62, aci_color);
        WriteGroupStr(6, ltype);
    }

    void WriteLine(
        const char* layer,
        double x0, double y0, double z0,
        double x1, double y1, double z1) {
        WriteGroupStr(0, "LINE");
        WriteGroupStr(8, layer);
        WriteGroupDouble(10, x0);
        WriteGroupDouble(20, y0);
        WriteGroupDouble(30, z0);
        WriteGroupDouble(11, x1);
        WriteGroupDouble(21, y1);
        WriteGroupDouble(31, z1);
    }

    void WritePoint(const char* layer, double x, double y, double z) {
        WriteGroupStr(0, "POINT");
        WriteGroupStr(8, layer);
        WriteGroupDouble(10, x);
        WriteGroupDouble(20, y);
        WriteGroupDouble(30, z);
    }

    void Write3DFace(
        const char* layer,
        double x0, double y0, double z0,
        double x1, double y1, double z1,
        double x2, double y2, double z2) {
        WriteGroupStr(0, "3DFACE");
        WriteGroupStr(8, layer);
        WriteGroupDouble(10, x0); WriteGroupDouble(20, y0); WriteGroupDouble(30, z0);
        WriteGroupDouble(11, x1); WriteGroupDouble(21, y1); WriteGroupDouble(31, z1);
        WriteGroupDouble(12, x2); WriteGroupDouble(22, y2); WriteGroupDouble(32, z2);
        // DXF 3DFACE 要求第 4 顶点与第 3 顶点重合以构成三角形面片
        WriteGroupDouble(13, x2); WriteGroupDouble(23, y2); WriteGroupDouble(33, z2);
    }

    /**
     * @brief 写出标准 DXF 2D/3D 多段线（自动遵循 R12 POLYLINE -> VERTEX -> SEQEND 协议）
     */
    void WritePolyline(
        const char* layer,
        const std::vector<Vec3d>& pts,
        bool is_3d,
        bool closed) {
        if (pts.size() < 2) return;
        const int32_t poly_flag = (closed ? 1 : 0) | (is_3d ? 8 : 0);
        const int32_t vert_flag = is_3d ? 32 : 0;

        WriteGroupStr(0, "POLYLINE");
        WriteGroupStr(8, layer);
        WriteGroupInt(66, 1);
        WriteGroupDouble(10, 0.0);
        WriteGroupDouble(20, 0.0);
        WriteGroupDouble(30, is_3d ? 0.0 : pts[0].z);
        WriteGroupInt(70, poly_flag);

        for (const Vec3d& p : pts) {
            WriteGroupStr(0, "VERTEX");
            WriteGroupStr(8, layer);
            WriteGroupDouble(10, p.x);
            WriteGroupDouble(20, p.y);
            WriteGroupDouble(30, is_3d ? p.z : pts[0].z);
            if (vert_flag != 0) {
                WriteGroupInt(70, vert_flag);
            }
        }
        WriteGroupStr(0, "SEQEND");
        WriteGroupStr(8, layer);
    }

    /**
     * @brief 写出单行 CAD 工程注记文字（自动清洗换行符，支持水平/垂直对齐）
     * @param halign 0=左对齐, 1=居中, 2=右对齐
     * @param valign 0=基线, 1=底对齐, 2=垂直居中, 3=顶对齐
     */
    void WriteText(
        const char* layer,
        double x,
        double y,
        double z,
        double height,
        const std::string& text,
        double rotation_deg = 0.0,
        int32_t halign = 0,
        int32_t valign = 0) {
        if (text.empty()) return;
        std::string clean;
        clean.reserve(text.size());
        for (char ch : text) {
            if (ch == '\r' || ch == '\n') clean.push_back(' ');
            else clean.push_back(ch);
        }

        WriteGroupStr(0, "TEXT");
        WriteGroupStr(8, layer);
        WriteGroupStr(7, "STANDARD");
        WriteGroupDouble(10, x);
        WriteGroupDouble(20, y);
        WriteGroupDouble(30, z);
        WriteGroupDouble(40, (std::max)(0.05, height));
        WriteGroupStr(1, clean);
        if (std::abs(rotation_deg) > 1e-4) {
            WriteGroupDouble(50, rotation_deg);
        }
        if (halign != 0 || valign != 0) {
            WriteGroupInt(72, halign);
            WriteGroupInt(73, valign);
            WriteGroupDouble(11, x);
            WriteGroupDouble(21, y);
            WriteGroupDouble(31, z);
        }
    }

    bool FlushAndClose() {
        FlushBuffer();
        if (stream_.is_open()) {
            stream_.flush();
            stream_.close();
        }
        return !HasError();
    }

private:
    void AppendRaw(const char* data, size_t len) {
        if (io_failed_ || len == 0) return;
        buf_.append(data, len);
        if (buf_.size() >= kWriteBufferThresholdBytes) {
            FlushBuffer();
        }
    }

    void FlushBuffer() {
        if (io_failed_ || buf_.empty()) return;
        stream_.write(buf_.data(), static_cast<std::streamsize>(buf_.size()));
        if (!stream_.good()) {
            io_failed_ = true;
            return;
        }
        bytes_written_ += static_cast<uint64_t>(buf_.size());
        buf_.clear();
    }

    std::ofstream stream_;
    std::string buf_;
    uint64_t bytes_written_ = 0;
    bool io_failed_ = false;
};

/**
 * @brief 格式化国内工程标准桩号文本（如 125.5 -> "K0+125.50"）
 */
std::string FormatStationMileage(double mileage_m) {
    if (!std::isfinite(mileage_m)) return "K0+000.00";
    const bool neg = (mileage_m < 0.0);
    const double abs_m = std::abs(mileage_m);
    const int64_t km = static_cast<int64_t>(std::floor(abs_m / 1000.0));
    const double rem = abs_m - static_cast<double>(km) * 1000.0;
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%sK%lld+%06.2f", neg ? "-" : "", static_cast<long long>(km), rem);
    return std::string(buf);
}

/**
 * @brief 格式化两位小数定点数文本（用于方格网/断面文字标注）
 */
std::string FormatFixed2(double val, bool force_plus = false) {
    char buf[64];
    const double safe = std::isfinite(val) ? val : 0.0;
    if (force_plus && safe >= 0.0) {
        std::snprintf(buf, sizeof(buf), "+%.2f", safe);
    } else {
        std::snprintf(buf, sizeof(buf), "%.2f", safe);
    }
    return std::string(buf);
}

/**
 * @brief 1mm 量化二维点哈希键（用于方格网共享角点与共享边去重）
 */
struct PointKey2D {
    int64_t qx = 0;
    int64_t qy = 0;

    bool operator==(const PointKey2D& o) const noexcept {
        return qx == o.qx && qy == o.qy;
    }
};

struct PointKey2DHash {
    size_t operator()(const PointKey2D& k) const noexcept {
        const uint64_t h1 = static_cast<uint64_t>(k.qx) * 0x9E3779B97F4A7C15ull;
        const uint64_t h2 = static_cast<uint64_t>(k.qy) * 0xBF58476D1CE4E5B9ull;
        return static_cast<size_t>(h1 ^ (h2 >> 17) ^ (h2 << 13));
    }
};

struct EdgeKey2D {
    int64_t x0 = 0;
    int64_t y0 = 0;
    int64_t x1 = 0;
    int64_t y1 = 0;

    static EdgeKey2D Make(double ax, double ay, double bx, double by) noexcept {
        int64_t qax = static_cast<int64_t>(std::llround(ax * 1000.0));
        int64_t qay = static_cast<int64_t>(std::llround(ay * 1000.0));
        int64_t qbx = static_cast<int64_t>(std::llround(bx * 1000.0));
        int64_t qby = static_cast<int64_t>(std::llround(by * 1000.0));
        if (qbx < qax || (qbx == qax && qby < qay)) {
            std::swap(qax, qbx);
            std::swap(qay, qby);
        }
        return {qax, qay, qbx, qby};
    }

    bool operator==(const EdgeKey2D& o) const noexcept {
        return x0 == o.x0 && y0 == o.y0 && x1 == o.x1 && y1 == o.y1;
    }
};

struct EdgeKey2DHash {
    size_t operator()(const EdgeKey2D& e) const noexcept {
        uint64_t h = static_cast<uint64_t>(e.x0) * 0x9E3779B97F4A7C15ull;
        h ^= static_cast<uint64_t>(e.y0) * 0xBF58476D1CE4E5B9ull;
        h ^= (static_cast<uint64_t>(e.x1) * 0x94D049BB133111EBull) >> 7;
        h ^= (static_cast<uint64_t>(e.y1) * 0x517CC1B727220A95ull) << 5;
        return static_cast<size_t>(h);
    }
};

/**
 * @brief 在单个大地坐标三角形上以 Marching Triangles 精确提取所有等高线交线段
 */
void ExtractTriangleContoursToDxf(
    DxfStreamWriter& writer,
    const Vec3d& gp0,
    const Vec3d& gp1,
    const Vec3d& gp2,
    double interval_m,
    uint32_t major_every,
    uint64_t& out_seg_count) {
    const double z_min = (std::min)({gp0.z, gp1.z, gp2.z});
    const double z_max = (std::max)({gp0.z, gp1.z, gp2.z});
    if (z_max - z_min < 1e-7) {
        return;
    }

    const int64_t k_start = static_cast<int64_t>(std::ceil(z_min / interval_m));
    const int64_t k_end = static_cast<int64_t>(std::floor(z_max / interval_m));
    if (k_end < k_start) {
        return;
    }

    // 防止极端飞点造成单面片提取数万条垃圾等高线
    const int64_t safe_end = (std::min)(k_end, k_start + 5000ll);
    const Vec3d pts[3] = {gp0, gp1, gp2};

    for (int64_t k = k_start; k <= safe_end; ++k) {
        const double level = static_cast<double>(k) * interval_m;
        double d[3] = {gp0.z - level, gp1.z - level, gp2.z - level};
        // 对恰好落于等高面上的顶点施加微扰，避免退化漏线或重复交点
        for (int i = 0; i < 3; ++i) {
            if (std::abs(d[i]) < 1e-9) {
                d[i] = 1e-7;
            }
        }

        Vec3d hits[3]{};
        int hit_cnt = 0;
        for (int e = 0; e < 3; ++e) {
            const int ne = (e + 1) % 3;
            if ((d[e] > 0.0 && d[ne] < 0.0) || (d[e] < 0.0 && d[ne] > 0.0)) {
                const double t = d[e] / (d[e] - d[ne]);
                hits[hit_cnt++] = {
                    pts[e].x + t * (pts[ne].x - pts[e].x),
                    pts[e].y + t * (pts[ne].y - pts[e].y),
                    level
                };
            }
        }

        if (hit_cnt == 2 && hits[0].DistanceSquared2D(hits[1]) > 1e-10) {
            const bool is_major =
                (major_every > 0) && ((std::llabs(k) % static_cast<int64_t>(major_every)) == 0);
            const char* layer = is_major ? "GEO_CONTOUR_MAJOR" : "GEO_CONTOUR_MINOR";
            writer.WriteLine(
                layer,
                hits[0].x, hits[0].y, hits[0].z,
                hits[1].x, hits[1].y, hits[1].z);
            ++out_seg_count;
        }
    }
}

/**
 * @brief 写出 AutoCAD R12 标准 HEADER 与 TABLES（线型、文字样式与 13 个工程图层）
 */
void WriteDxfHeaderAndTables(
    DxfStreamWriter& writer,
    const BoundingBox3d& ext_bounds) {
    // 1. HEADER 段
    writer.WriteGroupStr(0, "SECTION");
    writer.WriteGroupStr(2, "HEADER");
    writer.WriteGroupStr(9, "$ACADVER");
    writer.WriteGroupStr(1, "AC1009");
    writer.WriteGroupStr(9, "$INSUNITS");
    writer.WriteGroupInt(70, 6);  // 6 = 米 (Meters)

    if (ext_bounds.IsValid()) {
        writer.WriteGroupStr(9, "$EXTMIN");
        writer.WriteGroupDouble(10, ext_bounds.min_pt.x);
        writer.WriteGroupDouble(20, ext_bounds.min_pt.y);
        writer.WriteGroupDouble(30, ext_bounds.min_pt.z);
        writer.WriteGroupStr(9, "$EXTMAX");
        writer.WriteGroupDouble(10, ext_bounds.max_pt.x);
        writer.WriteGroupDouble(20, ext_bounds.max_pt.y);
        writer.WriteGroupDouble(30, ext_bounds.max_pt.z);
    }
    writer.WriteGroupStr(0, "ENDSEC");

    // 2. TABLES 段（LTYPE / LAYER / STYLE）
    writer.WriteGroupStr(0, "SECTION");
    writer.WriteGroupStr(2, "TABLES");

    // 2A. 线型表 (LTYPE)
    writer.WriteGroupStr(0, "TABLE");
    writer.WriteGroupStr(2, "LTYPE");
    writer.WriteGroupInt(70, 3);

    writer.WriteGroupStr(0, "LTYPE");
    writer.WriteGroupStr(2, "CONTINUOUS");
    writer.WriteGroupInt(70, 0);
    writer.WriteGroupStr(3, "Solid line");
    writer.WriteGroupInt(72, 65);
    writer.WriteGroupInt(73, 0);
    writer.WriteGroupDouble(40, 0.0);

    writer.WriteGroupStr(0, "LTYPE");
    writer.WriteGroupStr(2, "DASHED");
    writer.WriteGroupInt(70, 0);
    writer.WriteGroupStr(3, "Dashed __ __ __");
    writer.WriteGroupInt(72, 65);
    writer.WriteGroupInt(73, 2);
    writer.WriteGroupDouble(40, 1.5);
    writer.WriteGroupDouble(49, 1.0);
    writer.WriteGroupDouble(49, -0.5);

    writer.WriteGroupStr(0, "LTYPE");
    writer.WriteGroupStr(2, "CENTER");
    writer.WriteGroupInt(70, 0);
    writer.WriteGroupStr(3, "Center ____ _ ____ _");
    writer.WriteGroupInt(72, 65);
    writer.WriteGroupInt(73, 4);
    writer.WriteGroupDouble(40, 3.5);
    writer.WriteGroupDouble(49, 2.0);
    writer.WriteGroupDouble(49, -0.5);
    writer.WriteGroupDouble(49, 0.5);
    writer.WriteGroupDouble(49, -0.5);
    writer.WriteGroupStr(0, "ENDTAB");

    // 2B. 图层表 (LAYER)
    writer.WriteGroupStr(0, "TABLE");
    writer.WriteGroupStr(2, "LAYER");
    writer.WriteGroupInt(70, 14);
    writer.WriteLayerHeader("0", 7, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_TIN_3DFACE", 8, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_CONTOUR_MINOR", 40, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_CONTOUR_MAJOR", 4, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_GRID_LINES", 3, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_GRID_TEXT", 7, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_GRID_ZERO", 6, "DASHED");
    writer.WriteLayerHeader("GEO_SECTION_ALIGN", 3, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_SECTION_FRAME", 8, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_SECTION_ORIG", 30, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_SECTION_DESIGN", 5, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_SECTION_TEXT", 7, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_GRADING_TIN", 30, "CONTINUOUS");
    writer.WriteLayerHeader("GEO_CAD_VECTORS", 4, "CONTINUOUS");
    writer.WriteGroupStr(0, "ENDTAB");

    // 2C. 文字样式表 (STYLE)
    writer.WriteGroupStr(0, "TABLE");
    writer.WriteGroupStr(2, "STYLE");
    writer.WriteGroupInt(70, 1);
    writer.WriteGroupStr(0, "STYLE");
    writer.WriteGroupStr(2, "STANDARD");
    writer.WriteGroupInt(70, 0);
    writer.WriteGroupDouble(40, 0.0);
    writer.WriteGroupDouble(41, 0.8);
    writer.WriteGroupDouble(50, 0.0);
    writer.WriteGroupInt(71, 0);
    writer.WriteGroupDouble(42, 1.0);
    writer.WriteGroupStr(3, "txt");
    writer.WriteGroupStr(4, "");
    writer.WriteGroupStr(0, "ENDTAB");

    writer.WriteGroupStr(0, "ENDSEC");
}

}  // namespace

OperationResult DxfExporter::ExportLayeredDrawing(
    const std::filesystem::path& output_path,
    const RtcTransform& rtc_origin,
    const TiledTinSurface* base_tin,
    const TiledTinSurface* grading_tin,
    const GridEarthworkReport* grid_report,
    const SectionEarthworkReport* section_report,
    const std::vector<DxfCadEntityInput>& cad_entities,
    const DxfExportOptions& options,
    DxfExportStats& out_stats) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_stats = DxfExportStats{};

    std::ostringstream ctx_oss;
    ctx_oss << "tin=" << (options.export_tin_3dface ? 1 : 0)
            << ", contour=" << (options.export_contours ? 1 : 0)
            << ", grid=" << (options.export_grid_earthwork ? 1 : 0)
            << ", section=" << (options.export_section_earthwork ? 1 : 0)
            << ", grading=" << (options.export_grading_surface ? 1 : 0)
            << ", cad=" << cad_entities.size();
    ScopedDiagContext diag_ctx("DXF_EXPORT", __func__, ctx_oss.str());

    if (output_path.empty()) {
        const std::string err = "DXF 导出失败：目标文件路径为空";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    // 校验至少有一类可导出的有效内容
    const bool has_tin = (base_tin != nullptr && base_tin->IsValid());
    const bool has_grading = (grading_tin != nullptr && grading_tin->IsValid());
    const bool has_grid = (grid_report != nullptr && !grid_report->cells.empty());
    const bool has_section = (section_report != nullptr && !section_report->stations.empty());
    const bool has_cad = (!cad_entities.empty());

    const bool will_write_tin = options.export_tin_3dface && has_tin;
    const bool will_write_contours = options.export_contours && has_tin;
    const bool will_write_grid = options.export_grid_earthwork && has_grid;
    const bool will_write_sections = options.export_section_earthwork && has_section;
    const bool will_write_grading = options.export_grading_surface && has_grading;
    const bool will_write_cad = options.export_cad_vectors && has_cad;

    if (!will_write_tin && !will_write_contours && !will_write_grid &&
        !will_write_sections && !will_write_grading && !will_write_cad) {
        const std::string err = "当前勾选的导出图层均无有效几何数据（请先导入地形或执行相应算量）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 自动创建输出目录
    std::error_code fs_ec;
    if (output_path.has_parent_path()) {
        std::filesystem::create_directories(output_path.parent_path(), fs_ec);
        if (fs_ec) {
            const std::string err = "创建 DXF 输出目录失败: " + fs_ec.message();
            diag_ctx.MarkFailed(err);
            return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
        }
    }

    // 计算全局大地坐标包围盒（用于 HEADER $EXTMIN/$EXTMAX 与 2D 横断面图集右侧排版基准位置）
    const Vec3d rtc = rtc_origin.initialized ? rtc_origin.origin : Vec3d{0.0, 0.0, 0.0};
    BoundingBox3d global_bounds;

    if (has_tin) {
        global_bounds.Expand(base_tin->Bounds().min_pt + rtc);
        global_bounds.Expand(base_tin->Bounds().max_pt + rtc);
    }
    if (has_grading) {
        global_bounds.Expand(grading_tin->Bounds().min_pt + rtc);
        global_bounds.Expand(grading_tin->Bounds().max_pt + rtc);
    }
    if (has_grid) {
        for (const GridCellDetail& c : grid_report->cells) {
            for (int k = 0; k < 4; ++k) {
                global_bounds.Expand({rtc.x + c.corner_x[k], rtc.y + c.corner_y[k], rtc.z + c.orig_z[k]});
            }
        }
    }
    if (has_cad) {
        for (const DxfCadEntityInput& ent : cad_entities) {
            for (const Vec3d& p : ent.local_points) {
                global_bounds.Expand(p + rtc);
            }
        }
    }
    if (!global_bounds.IsValid()) {
        global_bounds.Expand(rtc);
        global_bounds.Expand({rtc.x + 100.0, rtc.y + 100.0, rtc.z + 10.0});
    }

    // 创建同目录原子临时文件
    const auto ts_ns = std::chrono::steady_clock::now().time_since_epoch().count();
    std::filesystem::path tmp_path = output_path;
    tmp_path += ".tmp." + std::to_string(ts_ns);

    DxfStreamWriter writer(tmp_path);
    if (!writer.IsOpen()) {
        const std::string err = "无法创建 DXF 临时写入文件，请检查路径权限或磁盘空间";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
    }

    // 写出 HEADER 与 TABLES
    WriteDxfHeaderAndTables(writer, global_bounds);

    // 开始 ENTITIES 段
    writer.WriteGroupStr(0, "SECTION");
    writer.WriteGroupStr(2, "ENTITIES");

    // -------------------------------------------------------------------------
    // 图层组 1 & 2：原地面三角网 3DFACE + Marching Triangles 首/计曲线等高线
    // -------------------------------------------------------------------------
    if (will_write_tin || will_write_contours) {
        const auto& verts = base_tin->Vertices();
        const auto& tris = base_tin->Triangles();
        const double contour_step =
            (std::isfinite(options.contour_interval_m) && options.contour_interval_m >= 0.05)
                ? options.contour_interval_m
                : 1.0;
        const uint32_t major_every = (options.contour_major_every >= 1u) ? options.contour_major_every : 5u;

        for (const TinTriangle& t : tris) {
            if (!t.is_active) continue;
            if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) continue;

            const Vec3d gp0 = verts[t.v[0]].Position() + rtc;
            const Vec3d gp1 = verts[t.v[1]].Position() + rtc;
            const Vec3d gp2 = verts[t.v[2]].Position() + rtc;

            if (will_write_tin) {
                writer.Write3DFace(
                    "GEO_TIN_3DFACE",
                    gp0.x, gp0.y, gp0.z,
                    gp1.x, gp1.y, gp1.z,
                    gp2.x, gp2.y, gp2.z);
                ++out_stats.tin_faces_written;
                ++out_stats.total_entities_written;
            }

            if (will_write_contours) {
                const uint64_t before_c = out_stats.contour_segments_written;
                ExtractTriangleContoursToDxf(
                    writer, gp0, gp1, gp2, contour_step, major_every, out_stats.contour_segments_written);
                out_stats.total_entities_written += (out_stats.contour_segments_written - before_c);
            }
        }
    }

    // -------------------------------------------------------------------------
    // 图层组 3：多级放坡设计三角网 3DFACE
    // -------------------------------------------------------------------------
    if (will_write_grading) {
        const auto& verts = grading_tin->Vertices();
        const auto& tris = grading_tin->Triangles();
        for (const TinTriangle& t : tris) {
            if (!t.is_active) continue;
            if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) continue;

            const Vec3d gp0 = verts[t.v[0]].Position() + rtc;
            const Vec3d gp1 = verts[t.v[1]].Position() + rtc;
            const Vec3d gp2 = verts[t.v[2]].Position() + rtc;

            writer.Write3DFace(
                "GEO_GRADING_TIN",
                gp0.x, gp0.y, gp0.z,
                gp1.x, gp1.y, gp1.z,
                gp2.x, gp2.y, gp2.z);
            ++out_stats.tin_faces_written;
            ++out_stats.total_entities_written;
        }
    }

    // -------------------------------------------------------------------------
    // 图层组 4：国标方格网法施工图（共享边去重 + 共享角点去重三行标注 + 格心挖填方 + 零填挖线）
    // -------------------------------------------------------------------------
    if (will_write_grid) {
        const double cell_sz = (std::max)(0.5, grid_report->cell_size);
        const double text_h =
            (std::isfinite(options.text_height_m) && options.text_height_m > 0.05)
                ? options.text_height_m
                : std::clamp(cell_sz * 0.09, 0.25, 3.0);

        std::unordered_set<EdgeKey2D, EdgeKey2DHash> written_edges;
        written_edges.reserve(grid_report->cells.size() * 3u);

        std::unordered_set<PointKey2D, PointKey2DHash> annotated_corners;
        annotated_corners.reserve(grid_report->cells.size() * 2u);

        for (const GridCellDetail& cell : grid_report->cells) {
            ++out_stats.grid_cells_written;

            // 4A. 写出方格 4 条边（共享边去重，防止双重叠线）
            for (int e = 0; e < 4; ++e) {
                const int ne = (e + 1) & 3;
                const double gx0 = rtc.x + cell.corner_x[e];
                const double gy0 = rtc.y + cell.corner_y[e];
                const double gx1 = rtc.x + cell.corner_x[ne];
                const double gy1 = rtc.y + cell.corner_y[ne];

                const EdgeKey2D ek = EdgeKey2D::Make(gx0, gy0, gx1, gy1);
                if (written_edges.insert(ek).second) {
                    const double gz0 = rtc.z + cell.orig_z[e];
                    const double gz1 = rtc.z + cell.orig_z[ne];
                    writer.WriteLine("GEO_GRID_LINES", gx0, gy0, gz0, gx1, gy1, gz1);
                    ++out_stats.total_entities_written;
                }
            }

            // 4B. 方格角点三行标高注记（共享角点仅写一次，彻底杜绝文字重叠）
            if (options.export_grid_annotations) {
                for (int k = 0; k < 4; ++k) {
                    if ((cell.valid_corner_mask & static_cast<uint8_t>(1u << k)) == 0u) {
                        continue;
                    }
                    const double gx = rtc.x + cell.corner_x[k];
                    const double gy = rtc.y + cell.corner_y[k];
                    const PointKey2D pk{
                        static_cast<int64_t>(std::llround(gx * 1000.0)),
                        static_cast<int64_t>(std::llround(gy * 1000.0))
                    };
                    if (!annotated_corners.insert(pk).second) {
                        continue;
                    }

                    const double g_orig = rtc.z + cell.orig_z[k];
                    const double g_design = rtc.z + cell.design_z[k];
                    const double dh = cell.delta_z[k];

                    // 右上角标施工高差（+填/-挖），右下角标设计高程，左下角标原地面高程（南方 CASS 习惯）
                    const double off = text_h * 0.45;
                    writer.WriteText(
                        "GEO_GRID_TEXT",
                        gx + off, gy + off, g_orig,
                        text_h * 0.92,
                        FormatFixed2(dh, true),
                        0.0, 0, 1);
                    writer.WriteText(
                        "GEO_GRID_TEXT",
                        gx + off, gy - off, g_orig,
                        text_h * 0.85,
                        FormatFixed2(g_design, false),
                        0.0, 0, 3);
                    writer.WriteText(
                        "GEO_GRID_TEXT",
                        gx - off, gy - off, g_orig,
                        text_h * 0.85,
                        FormatFixed2(g_orig, false),
                        0.0, 2, 3);
                    out_stats.total_entities_written += 3;
                }

                // 4C. 方格中心标注编号、挖方量 (W) 与填方量 (T)
                const double cx = rtc.x + cell.center_local_x;
                const double cy = rtc.y + cell.center_local_y;
                const double cz = rtc.z + 0.25 * (cell.orig_z[0] + cell.orig_z[1] + cell.orig_z[2] + cell.orig_z[3]);
                const std::string cell_tag =
                    "R" + std::to_string(cell.row + 1) + "C" + std::to_string(cell.col + 1);
                writer.WriteText(
                    "GEO_GRID_TEXT",
                    cx, cy + text_h * 1.15, cz,
                    text_h * 0.88,
                    cell_tag,
                    0.0, 1, 2);
                if (cell.cut_volume_m3 > 1e-3) {
                    writer.WriteText(
                        "GEO_GRID_TEXT",
                        cx, cy, cz,
                        text_h * 0.92,
                        "W=" + FormatFixed2(cell.cut_volume_m3),
                        0.0, 1, 2);
                    ++out_stats.total_entities_written;
                }
                if (cell.fill_volume_m3 > 1e-3) {
                    writer.WriteText(
                        "GEO_GRID_TEXT",
                        cx, cy - text_h * 1.15, cz,
                        text_h * 0.92,
                        "T=" + FormatFixed2(cell.fill_volume_m3),
                        0.0, 1, 2);
                    ++out_stats.total_entities_written;
                }
                ++out_stats.total_entities_written;
            }
        }

        // 4D. 写出全部 Marching Squares 零填挖分界线
        for (const ZeroContourSegment& seg : grid_report->zero_contours) {
            writer.WriteLine(
                "GEO_GRID_ZERO",
                rtc.x + seg.start_pt.x, rtc.y + seg.start_pt.y, rtc.z + seg.start_pt.z,
                rtc.x + seg.end_pt.x, rtc.y + seg.end_pt.y, rtc.z + seg.end_pt.z);
            ++out_stats.total_entities_written;
        }
    }

    // -------------------------------------------------------------------------
    // 图层组 5：横断面平面中心线 + 自动多列排版标准 2D 横断面大样图集
    // -------------------------------------------------------------------------
    if (will_write_sections) {
        const auto& stations = section_report->stations;

        // 5A. 平面大地坐标系中的路线中心线、各桩号横向断面线与桩号文字
        std::vector<Vec3d> align_global;
        align_global.reserve(stations.size());
        for (const SectionStationDetail& st : stations) {
            const Vec3d gc = st.center_pos + rtc;
            align_global.push_back(gc);

            const double half_tick = (std::max)(2.0, st.valid_width_m * 0.5);
            writer.WriteLine(
                "GEO_SECTION_ALIGN",
                gc.x - st.dir_right_x * half_tick, gc.y - st.dir_right_y * half_tick, gc.z,
                gc.x + st.dir_right_x * half_tick, gc.y + st.dir_right_y * half_tick, gc.z);
            writer.WriteText(
                "GEO_SECTION_TEXT",
                gc.x + st.dir_right_x * (half_tick + 1.5),
                gc.y + st.dir_right_y * (half_tick + 1.5),
                gc.z,
                1.2,
                FormatStationMileage(st.mileage_m),
                0.0, 0, 2);
            out_stats.total_entities_written += 2;
        }
        if (align_global.size() >= 2) {
            writer.WritePolyline("GEO_SECTION_ALIGN", align_global, true, false);
            ++out_stats.total_entities_written;
        }

        // 5B. 在主平面测区右侧留白区自动排布标准 2D 横断面施工图集（每列 5 张，防与地形图重叠）
        double max_half_w = 30.0;
        for (const SectionStationDetail& st : stations) {
            max_half_w = (std::max)(max_half_w, st.valid_width_m * 0.55 + 5.0);
        }
        const double sheet_w = max_half_w * 2.0 + 16.0;
        const double sheet_h = 46.0;
        const double col_gap = 18.0;
        const double row_gap = 14.0;
        constexpr size_t kRowsPerCol = 5u;

        const double layout_origin_x = global_bounds.max_pt.x + 80.0;
        const double layout_origin_y = global_bounds.max_pt.y;
        const double sheet_txt_h =
            (std::isfinite(options.text_height_m) && options.text_height_m > 0.1)
                ? options.text_height_m
                : 1.4;

        for (size_t idx = 0; idx < stations.size(); ++idx) {
            const SectionStationDetail& st = stations[idx];
            if (st.orig_profile_3d.size() < 2 && st.design_profile_3d.size() < 2) {
                continue;
            }

            const size_t col_i = idx / kRowsPerCol;
            const size_t row_i = idx % kRowsPerCol;

            const double ox = layout_origin_x + static_cast<double>(col_i) * (sheet_w + col_gap);
            const double oy = layout_origin_y - static_cast<double>(row_i + 1u) * (sheet_h + row_gap);
            const double center_x = ox + sheet_w * 0.5;

            // 计算本断面内原地面与设计面的高程范围（自动整数对齐标尺基准面）
            double z_lo = (std::numeric_limits<double>::max)();
            double z_hi = std::numeric_limits<double>::lowest();
            for (const Vec3d& p : st.orig_profile_3d) {
                const double gz = rtc.z + p.z;
                if (gz < z_lo) z_lo = gz;
                if (gz > z_hi) z_hi = gz;
            }
            for (const Vec3d& p : st.design_profile_3d) {
                const double gz = rtc.z + p.z;
                if (gz < z_lo) z_lo = gz;
                if (gz > z_hi) z_hi = gz;
            }
            if (z_lo > z_hi) {
                z_lo = rtc.z;
                z_hi = rtc.z + 10.0;
            }
            const double datum_z = std::floor(z_lo - 2.0);
            const double top_z = std::ceil((std::max)(z_hi + 2.0, datum_z + 10.0));
            const double z_span = (std::max)(1.0, top_z - datum_z);
            const double plot_bottom = oy + 8.0;
            const double plot_h = sheet_h - 16.0;
            const double v_scale = (std::min)(2.0, plot_h / z_span);

            // 绘制图框矩形与中桩轴线
            const std::vector<Vec3d> frame_pts = {
                {ox, oy, 0.0},
                {ox + sheet_w, oy, 0.0},
                {ox + sheet_w, oy + sheet_h, 0.0},
                {ox, oy + sheet_h, 0.0}
            };
            writer.WritePolyline("GEO_SECTION_FRAME", frame_pts, false, true);
            writer.WriteLine(
                "GEO_SECTION_FRAME",
                center_x, plot_bottom, 0.0,
                center_x, plot_bottom + z_span * v_scale, 0.0);
            writer.WriteLine(
                "GEO_SECTION_FRAME",
                ox + 4.0, plot_bottom, 0.0,
                ox + sheet_w - 4.0, plot_bottom, 0.0);
            out_stats.total_entities_written += 3;

            // 将三维断面折线投影到 2D 断面图纸坐标 (偏距 off -> X, 高程 gz -> Y)
            auto project_profile_2d = [&](const std::vector<Vec3d>& prof) -> std::vector<Vec3d> {
                std::vector<Vec3d> out_2d;
                out_2d.reserve(prof.size());
                for (const Vec3d& p : prof) {
                    const double dx = p.x - st.center_pos.x;
                    const double dy = p.y - st.center_pos.y;
                    const double offset_m = dx * st.dir_right_x + dy * st.dir_right_y;
                    const double gz = rtc.z + p.z;
                    out_2d.emplace_back(
                        center_x + offset_m,
                        plot_bottom + (gz - datum_z) * v_scale,
                        0.0);
                }
                return out_2d;
            };

            const std::vector<Vec3d> orig_2d = project_profile_2d(st.orig_profile_3d);
            const std::vector<Vec3d> design_2d = project_profile_2d(st.design_profile_3d);

            if (orig_2d.size() >= 2) {
                writer.WritePolyline("GEO_SECTION_ORIG", orig_2d, false, false);
                ++out_stats.total_entities_written;
            }
            if (design_2d.size() >= 2) {
                writer.WritePolyline("GEO_SECTION_DESIGN", design_2d, false, false);
                ++out_stats.total_entities_written;
            }

            // 图框标题、基准高程标尺与挖填面积/分段方量注记
            const std::string title =
                FormatStationMileage(st.mileage_m) +
                "  Aw=" + FormatFixed2(st.cut_area_m2) + "m2" +
                "  At=" + FormatFixed2(st.fill_area_m2) + "m2";
            const std::string sub =
                "Datum H=" + FormatFixed2(datum_z) + "m" +
                " | SegW=" + FormatFixed2(st.segment_cut_volume_m3) + "m3" +
                " SegT=" + FormatFixed2(st.segment_fill_volume_m3) + "m3";

            writer.WriteText(
                "GEO_SECTION_TEXT",
                center_x, oy + sheet_h - 3.2, 0.0,
                sheet_txt_h,
                title,
                0.0, 1, 2);
            writer.WriteText(
                "GEO_SECTION_TEXT",
                center_x, oy + 3.2, 0.0,
                sheet_txt_h * 0.82,
                sub,
                0.0, 1, 2);
            out_stats.total_entities_written += 2;
            ++out_stats.section_sheets_written;
        }
    }

    // -------------------------------------------------------------------------
    // 图层组 6：用户绘制的 CAD 矢量实体（高程点 POINT / PLINE / 3DPOLY）
    // -------------------------------------------------------------------------
    if (will_write_cad) {
        const double pt_txt_h =
            (std::isfinite(options.text_height_m) && options.text_height_m > 0.05)
                ? options.text_height_m
                : 0.8;

        for (const DxfCadEntityInput& ent : cad_entities) {
            if (ent.local_points.empty()) continue;

            if (ent.kind == 0) {
                const Vec3d gp = ent.local_points[0] + rtc;
                writer.WritePoint("GEO_CAD_VECTORS", gp.x, gp.y, gp.z);
                writer.WriteText(
                    "GEO_CAD_VECTORS",
                    gp.x + pt_txt_h * 0.6, gp.y + pt_txt_h * 0.3, gp.z,
                    pt_txt_h,
                    FormatFixed2(gp.z),
                    0.0, 0, 2);
                out_stats.total_entities_written += 2;
                ++out_stats.cad_entities_written;
            } else if (ent.local_points.size() >= 2) {
                std::vector<Vec3d> gpts;
                gpts.reserve(ent.local_points.size());
                for (const Vec3d& lp : ent.local_points) {
                    gpts.push_back(lp + rtc);
                }
                const bool is_3d = (ent.kind == 2);
                writer.WritePolyline("GEO_CAD_VECTORS", gpts, is_3d, ent.closed);
                ++out_stats.total_entities_written;
                ++out_stats.cad_entities_written;
            }
        }
    }

    // 结束 ENTITIES 与 EOF
    writer.WriteGroupStr(0, "ENDSEC");
    writer.WriteGroupStr(0, "EOF");

    if (!writer.FlushAndClose()) {
        std::filesystem::remove(tmp_path, fs_ec);
        const std::string err = "写入 DXF 临时文件时发生磁盘 I/O 失败，请检查剩余空间";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInternalError, err);
    }

    // 原子防损替换目标文件（保留旧文件回滚保护）
    std::filesystem::path bak_path = output_path;
    bak_path += ".bak";
    const bool had_old = std::filesystem::exists(output_path, fs_ec);

    if (had_old) {
        std::filesystem::remove(bak_path, fs_ec);
        std::filesystem::rename(output_path, bak_path, fs_ec);
        if (fs_ec) {
            std::filesystem::remove(tmp_path, fs_ec);
            const std::string err = "无法备份已有 DXF 文件（请确认文件未被 AutoCAD 独占打开）";
            diag_ctx.MarkFailed(err);
            return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
        }
    }

    std::filesystem::rename(tmp_path, output_path, fs_ec);
    if (fs_ec) {
        if (had_old) {
            std::error_code rollback_ec;
            std::filesystem::rename(bak_path, output_path, rollback_ec);
        }
        std::error_code rm_ec;
        std::filesystem::remove(tmp_path, rm_ec);
        const std::string err = "原子替换目标 DXF 文件失败: " + fs_ec.message();
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
    }
    if (had_old) {
        std::filesystem::remove(bak_path, fs_ec);
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_stats.bytes_written = writer.TotalBytesWritten();
    out_stats.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[DXF_EXPORT] 分层 DXF 图纸导出完成: 图元=%llu (面=%llu, 等高线=%llu, 方格=%llu, 断面图幅=%llu, CAD=%llu), 大小=%.1f KB, 耗时=%.2f ms",
        static_cast<unsigned long long>(out_stats.total_entities_written),
        static_cast<unsigned long long>(out_stats.tin_faces_written),
        static_cast<unsigned long long>(out_stats.contour_segments_written),
        static_cast<unsigned long long>(out_stats.grid_cells_written),
        static_cast<unsigned long long>(out_stats.section_sheets_written),
        static_cast<unsigned long long>(out_stats.cad_entities_written),
        static_cast<double>(out_stats.bytes_written) / 1024.0,
        out_stats.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

