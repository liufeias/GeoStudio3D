/**
 * @file dxf_importer.cpp
 * @brief 企业级 AutoCAD ASCII `.dxf` 矢量图纸无损双向导入引擎实现 (v2.8.0)
 *
 * 工程解析健壮性与性能实现要点：
 *   1. 【大文件高速流式状态机解析】：
 *      - 使用 1 MiB 输入流缓冲逐对读取 DXF `(group_code, value_line)` 组码对，彻底兼容 Windows CRLF、
 *        Unix LF 及带 UTF-8 BOM 头的文件；
 *      - 精准识别 `SECTION` / `ENDSEC` 与 `ENTITIES` 段，严格忽略 `HEADER`、`TABLES`、`BLOCKS`、
 *        `OBJECTS` 等非模型空间段，杜绝将图块库内部模板图元误加载到三维场景中；
 *      - 自动检测二进制 DXF 文件头 (`AutoCAD Binary DXF`) 并返回清晰中文引导提示。
 *   2. 【核心实体 100% 规范语义还原】：
 *      - `LWPOLYLINE`：按 DXF 标准语义，每个 `group 10` 开启一个新顶点，紧随其后的 `group 20` 与可选
 *        `group 42`（凸度 Bulge）绑定到该顶点，`group 38` 赋予整线统一标高，`group 70 & 1` 判定闭合；
 *      - `POLYLINE` + `VERTEX` + `SEQEND`：自动过滤 `Polyface Mesh (flag & 64)` 与 `Polygon Mesh (flag & 16)`
 *        控制节点，精准区分 2D `PLINE` 与 3D `3DPOLY` (`flag & 8`)，完整保留各顶点凸度；
 *      - `ARC` / `CIRCLE`：严格按逆时针起始/终止角跨越 360° 环绕处理，以指定弦长步长等弧长离散。
 *   3. 【统一主 RTC 原点自动归化】：
 *      - 先在原始双精度大地坐标下完成全部实体收集与全局包围盒计算；
 *      - 若工程尚无主 RTC 原点，自动以测区中心整十米坐标锁定主 RTC；若已存在则严格减去现有主 RTC，
 *        确保导入的红线与已有亿级点云、三角网处于同一浮点高精度坐标系。
 */

#include "geo_kernel/dxf_importer.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kDegToRad = kPi / 180.0;

/**
 * @brief 去除字符串首尾空白与回车换行符
 */
std::string TrimAscii(std::string_view sv) {
    size_t start = 0;
    while (start < sv.size() &&
           (sv[start] == ' ' || sv[start] == '\t' || sv[start] == '\r' || sv[start] == '\n')) {
        ++start;
    }
    size_t end = sv.size();
    while (end > start &&
           (sv[end - 1] == ' ' || sv[end - 1] == '\t' || sv[end - 1] == '\r' || sv[end - 1] == '\n')) {
        --end;
    }
    return std::string(sv.substr(start, end - start));
}

/**
 * @brief 将 ASCII 字母转为大写（用于不区分大小写比对 DXF 段名与图元名）
 */
std::string ToUpperAscii(std::string_view sv) {
    std::string out(sv.size(), '\0');
    for (size_t i = 0; i < sv.size(); ++i) {
        const unsigned char c = static_cast<unsigned char>(sv[i]);
        out[i] = (c >= 'a' && c <= 'z') ? static_cast<char>(c - 'a' + 'A') : static_cast<char>(c);
    }
    return out;
}

/**
 * @brief 容错解析整型组码
 */
bool ParseIntStrict(const std::string& s, int32_t& out_val) noexcept {
    if (s.empty()) return false;
    const char* begin = s.data();
    const char* end = begin + s.size();
    int32_t val = 0;
    const auto res = std::from_chars(begin, end, val);
    if (res.ec == std::errc() && res.ptr == end) {
        out_val = val;
        return true;
    }
    return false;
}

/**
 * @brief 容错解析双精度浮点数值（防 NaN/Inf）
 */
bool ParseDoubleSafe(const std::string& s, double& out_val) noexcept {
    if (s.empty()) return false;
    char* end_ptr = nullptr;
    const double val = std::strtod(s.c_str(), &end_ptr);
    if (end_ptr == s.c_str() || !std::isfinite(val)) {
        return false;
    }
    out_val = val;
    return true;
}

/**
 * @brief 正在解析中的单个图元临时累加状态
 */
struct RawEntityBuilder {
    std::string type;
    std::string layer = "0";
    int32_t flags = 0;

    // 通用坐标与标量参数
    double x0 = 0.0, y0 = 0.0, z0 = 0.0;
    double x1 = 0.0, y1 = 0.0, z1 = 0.0;
    double elevation = 0.0;
    double radius = 0.0;
    double start_angle_deg = 0.0;
    double end_angle_deg = 360.0;

    // LWPOLYLINE 顶点累加数组
    std::vector<DxfImportedVertex> lw_verts;
    bool has_x0 = false;
    bool has_y0 = false;
    bool has_x1 = false;
    bool has_y1 = false;

    void Reset(std::string new_type) {
        type = std::move(new_type);
        layer = "0";
        flags = 0;
        x0 = y0 = z0 = 0.0;
        x1 = y1 = z1 = 0.0;
        elevation = 0.0;
        radius = 0.0;
        start_angle_deg = 0.0;
        end_angle_deg = 360.0;
        lw_verts.clear();
        has_x0 = has_y0 = has_x1 = has_y1 = false;
    }
};

/**
 * @brief 经典 R12 POLYLINE -> VERTEX -> SEQEND 累加状态
 */
struct ClassicPolylineState {
    bool active = false;
    bool is_3d = false;
    bool is_mesh = false;
    bool closed = false;
    double constant_z = 0.0;
    std::string layer = "0";
    std::vector<DxfImportedVertex> verts;

    void Reset() {
        active = false;
        is_3d = false;
        is_mesh = false;
        closed = false;
        constant_z = 0.0;
        layer = "0";
        verts.clear();
    }
};

/**
 * @brief 读取下一组 DXF (group_code, value) 键值偶对
 */
bool ReadNextDxfPair(std::istream& in, int32_t& out_code, std::string& out_value) {
    std::string code_line;
    while (std::getline(in, code_line)) {
        // 剥离首行可能存在的 UTF-8 BOM
        if (code_line.size() >= 3 &&
            static_cast<unsigned char>(code_line[0]) == 0xEF &&
            static_cast<unsigned char>(code_line[1]) == 0xBB &&
            static_cast<unsigned char>(code_line[2]) == 0xBF) {
            code_line.erase(0, 3);
        }
        const std::string trimmed_code = TrimAscii(code_line);
        if (trimmed_code.empty()) {
            continue;
        }
        if (!ParseIntStrict(trimmed_code, out_code)) {
            return false;
        }
        if (!std::getline(in, out_value)) {
            return false;
        }
        out_value = TrimAscii(out_value);
        return true;
    }
    return false;
}

/**
 * @brief 将多段线中连续几乎重合的冗余节点做亚毫米级清洗
 */
std::vector<DxfImportedVertex> CleanPolylineVertices(
    const std::vector<DxfImportedVertex>& raw,
    bool closed) {
    std::vector<DxfImportedVertex> clean;
    clean.reserve(raw.size());
    for (const DxfImportedVertex& v : raw) {
        if (!std::isfinite(v.x) || !std::isfinite(v.y) || !std::isfinite(v.z)) {
            continue;
        }
        if (!clean.empty()) {
            const DxfImportedVertex& prev = clean.back();
            const double d2 = (v.x - prev.x) * (v.x - prev.x) +
                              (v.y - prev.y) * (v.y - prev.y) +
                              (v.z - prev.z) * (v.z - prev.z);
            if (d2 < 1e-10 && std::abs(prev.bulge) < 1e-9) {
                continue;
            }
        }
        clean.push_back(v);
    }
    // 若闭合多段线首尾点已完全重合，自动去重尾点（保持标准 closed=true 语义）
    if (closed && clean.size() >= 3) {
        const DxfImportedVertex& first = clean.front();
        const DxfImportedVertex& last = clean.back();
        const double d2 = (last.x - first.x) * (last.x - first.x) +
                          (last.y - first.y) * (last.y - first.y);
        if (d2 < 1e-8 && std::abs(last.bulge) < 1e-9) {
            clean.pop_back();
        }
    }
    return clean;
}

}  // namespace

OperationResult DxfImporter::ImportFile(
    const std::filesystem::path& input_path,
    RtcTransform& in_out_master_rtc,
    const DxfImportOptions& options,
    DxfImportReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = DxfImportReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "path=" << input_path.filename().string()
            << ", arc_step=" << options.arc_tessellate_step_m
            << ", max_ent=" << options.max_entities;
    ScopedDiagContext diag_ctx("DXF_IMPORT", __func__, ctx_oss.str());

    // 1. 文件存在性、大小与二进制格式预检
    std::error_code fs_ec;
    if (!std::filesystem::is_regular_file(input_path, fs_ec)) {
        const std::string err = "目标 DXF 文件不存在或不可访问";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kFileNotFound, err);
    }
    const uint64_t file_size = std::filesystem::file_size(input_path, fs_ec);
    if (fs_ec || file_size == 0) {
        const std::string err = "目标 DXF 文件为空文件 (0 字节)";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    out_report.file_bytes = file_size;

    std::ifstream in_stream(input_path, std::ios::binary);
    if (!in_stream.is_open()) {
        const std::string err = "无法打开目标 DXF 文件，请检查权限或文件占用状态";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kFileOpenFailed, err);
    }

    // 挂载 1 MiB 读缓冲加速超大 CAD 图纸解析
    std::vector<char> io_buf(1024u * 1024u);
    in_stream.rdbuf()->pubsetbuf(io_buf.data(), static_cast<std::streamsize>(io_buf.size()));

    // 检测二进制 DXF 签名头（AutoCAD Binary DXF）
    char magic_probe[24]{};
    in_stream.read(magic_probe, 22);
    const std::streamsize probe_len = in_stream.gcount();
    if (probe_len >= 18 && std::string_view(magic_probe, 18) == "AutoCAD Binary DXF") {
        const std::string err =
            "检测到二进制 DXF 文件，请在 AutoCAD/CASS 中另存为 ASCII 文本格式 DXF (如 R2000/R2010 DXF) 后导入";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kParseFormatError, err);
    }
    in_stream.clear();
    in_stream.seekg(0, std::ios::beg);

    const double arc_step =
        (std::isfinite(options.arc_tessellate_step_m) && options.arc_tessellate_step_m >= 0.1)
            ? options.arc_tessellate_step_m
            : 1.0;
    const uint32_t max_entities = std::clamp(options.max_entities, 100u, 200000u);
    const std::string filter_upper = ToUpperAscii(TrimAscii(options.layer_filter));

    std::vector<DxfImportedEntity> raw_global_entities;
    raw_global_entities.reserve(1024);

    auto accept_entity = [&](DxfImportedEntity&& ent) {
        if (!filter_upper.empty() && ToUpperAscii(ent.layer_name) != filter_upper) {
            ++out_report.skipped_entities;
            return;
        }
        if (raw_global_entities.size() >= max_entities) {
            out_report.truncated_by_limit = true;
            ++out_report.skipped_entities;
            return;
        }
        if (ent.kind == 0) {
            ++out_report.point_count;
            ent.display_name =
                "DXF点-" + ent.layer_name + "-" + std::to_string(out_report.point_count);
        } else if (ent.kind == 1) {
            ++out_report.pline_count;
            ent.display_name =
                "DXF线-" + ent.layer_name + "-" + std::to_string(out_report.pline_count);
        } else {
            ++out_report.poly3d_count;
            ent.display_name =
                "DXF三维线-" + ent.layer_name + "-" + std::to_string(out_report.poly3d_count);
        }
        raw_global_entities.push_back(std::move(ent));
    };

    RawEntityBuilder cur;
    ClassicPolylineState classic_poly;

    auto flush_current_entity = [&]() {
        if (cur.type.empty()) return;

        if (cur.type == "POINT") {
            if (options.import_points && cur.has_x0 && cur.has_y0) {
                DxfImportedEntity ent;
                ent.kind = 0;
                ent.closed = false;
                ent.constant_local_z = cur.z0;
                ent.layer_name = cur.layer;
                ent.vertices.push_back({cur.x0, cur.y0, cur.z0, 0.0});
                accept_entity(std::move(ent));
            } else {
                ++out_report.skipped_entities;
            }
        } else if (cur.type == "LINE") {
            if (options.import_polylines && cur.has_x0 && cur.has_y0 && cur.has_x1 && cur.has_y1) {
                const double d2 = (cur.x1 - cur.x0) * (cur.x1 - cur.x0) +
                                  (cur.y1 - cur.y0) * (cur.y1 - cur.y0);
                if (d2 > 1e-10) {
                    const bool is_3d = std::abs(cur.z1 - cur.z0) > 1e-4;
                    DxfImportedEntity ent;
                    ent.kind = is_3d ? 2 : 1;
                    ent.closed = false;
                    ent.constant_local_z = cur.z0;
                    ent.layer_name = cur.layer;
                    ent.vertices.push_back({cur.x0, cur.y0, cur.z0, 0.0});
                    ent.vertices.push_back({cur.x1, cur.y1, cur.z1, 0.0});
                    accept_entity(std::move(ent));
                } else {
                    ++out_report.skipped_entities;
                }
            } else {
                ++out_report.skipped_entities;
            }
        } else if (cur.type == "LWPOLYLINE") {
            if (options.import_polylines && cur.lw_verts.size() >= 2) {
                const bool closed = (cur.flags & 1) != 0;
                for (auto& v : cur.lw_verts) {
                    v.z = cur.elevation;
                }
                auto clean = CleanPolylineVertices(cur.lw_verts, closed);
                if (clean.size() >= 2) {
                    DxfImportedEntity ent;
                    ent.kind = 1;
                    ent.closed = closed && (clean.size() >= 3);
                    ent.constant_local_z = cur.elevation;
                    ent.layer_name = cur.layer;
                    ent.vertices = std::move(clean);
                    accept_entity(std::move(ent));
                } else {
                    ++out_report.skipped_entities;
                }
            } else {
                ++out_report.skipped_entities;
            }
        } else if (cur.type == "CIRCLE" || cur.type == "ARC") {
            if (options.import_polylines && cur.has_x0 && cur.has_y0 && cur.radius > 1e-4) {
                const bool is_circle = (cur.type == "CIRCLE");
                double a0 = is_circle ? 0.0 : cur.start_angle_deg;
                double a1 = is_circle ? 360.0 : cur.end_angle_deg;
                if (!is_circle) {
                    while (a1 <= a0) a1 += 360.0;
                }
                const double sweep_rad = (a1 - a0) * kDegToRad;
                const double arc_len = cur.radius * sweep_rad;
                const int segs = std::clamp(
                    static_cast<int>(std::ceil(arc_len / arc_step)),
                    is_circle ? 16 : 6,
                    360);

                DxfImportedEntity ent;
                ent.kind = 1;
                ent.closed = is_circle;
                ent.constant_local_z = cur.z0;
                ent.layer_name = cur.layer;
                ent.vertices.reserve(static_cast<size_t>(segs) + 1u);

                const int limit = is_circle ? segs : (segs + 1);
                for (int i = 0; i < limit; ++i) {
                    const double ang = a0 * kDegToRad + sweep_rad * (static_cast<double>(i) / static_cast<double>(segs));
                    ent.vertices.push_back({
                        cur.x0 + cur.radius * std::cos(ang),
                        cur.y0 + cur.radius * std::sin(ang),
                        cur.z0,
                        0.0
                    });
                }
                accept_entity(std::move(ent));
            } else {
                ++out_report.skipped_entities;
            }
        } else if (cur.type == "POLYLINE") {
            classic_poly.Reset();
            classic_poly.active = true;
            classic_poly.layer = cur.layer;
            classic_poly.closed = (cur.flags & 1) != 0;
            classic_poly.is_3d = (cur.flags & 8) != 0;
            classic_poly.is_mesh = ((cur.flags & 16) != 0) || ((cur.flags & 64) != 0);
            classic_poly.constant_z = cur.z0;
        } else if (cur.type == "VERTEX") {
            if (classic_poly.active && !classic_poly.is_mesh && cur.has_x0 && cur.has_y0) {
                // 跳过多面体网格面索引记录顶点（flag & 128 且不含 64）
                const bool is_face_record = ((cur.flags & 128) != 0) && ((cur.flags & 64) == 0);
                if (!is_face_record) {
                    const double vz = classic_poly.is_3d ? cur.z0 : classic_poly.constant_z;
                    const double bulge = (!cur.lw_verts.empty()) ? cur.lw_verts.back().bulge : 0.0;
                    classic_poly.verts.push_back({cur.x0, cur.y0, vz, bulge});
                }
            }
        } else if (cur.type == "SEQEND") {
            if (classic_poly.active && !classic_poly.is_mesh && options.import_polylines) {
                auto clean = CleanPolylineVertices(classic_poly.verts, classic_poly.closed);
                if (clean.size() >= 2) {
                    DxfImportedEntity ent;
                    ent.kind = classic_poly.is_3d ? 2 : 1;
                    ent.closed = classic_poly.closed && (clean.size() >= 3);
                    ent.constant_local_z =
                        classic_poly.is_3d ? clean.front().z : classic_poly.constant_z;
                    ent.layer_name = classic_poly.layer;
                    ent.vertices = std::move(clean);
                    accept_entity(std::move(ent));
                } else {
                    ++out_report.skipped_entities;
                }
            }
            classic_poly.Reset();
        } else {
            // 非矢量几何图元（如 TEXT / MTEXT / INSERT / HATCH 等）安全跳过计数
            ++out_report.skipped_entities;
        }

        cur.Reset("");
    };

    // 2. 主状态机：严格仅在 ENTITIES 段内解析图元，完整跳过 HEADER / TABLES / BLOCKS / OBJECTS
    bool in_section = false;
    bool awaiting_section_name = false;
    bool in_entities_section = false;

    int32_t code = 0;
    std::string val;

    while (ReadNextDxfPair(in_stream, code, val)) {
        if (code == 0) {
            const std::string tag = ToUpperAscii(val);
            if (in_entities_section) {
                flush_current_entity();
            }

            if (tag == "EOF") {
                break;
            }
            if (tag == "SECTION") {
                in_section = true;
                awaiting_section_name = true;
                in_entities_section = false;
                continue;
            }
            if (tag == "ENDSEC") {
                if (in_entities_section && classic_poly.active) {
                    cur.Reset("SEQEND");
                    flush_current_entity();
                }
                in_section = false;
                awaiting_section_name = false;
                in_entities_section = false;
                continue;
            }
            if (in_entities_section) {
                cur.Reset(tag);
            }
            continue;
        }

        if (in_section && awaiting_section_name) {
            if (code == 2) {
                in_entities_section = (ToUpperAscii(val) == "ENTITIES");
                awaiting_section_name = false;
            }
            continue;
        }

        if (!in_entities_section || cur.type.empty()) {
            continue;
        }

        // 解析当前实体属性组码
        double dval = 0.0;
        int32_t ival = 0;

        switch (code) {
            case 8:
                if (!val.empty()) cur.layer = val;
                break;
            case 70:
                if (ParseIntStrict(val, ival)) cur.flags = ival;
                break;
            case 38:
                if (ParseDoubleSafe(val, dval)) cur.elevation = dval;
                break;
            case 10:
                if (ParseDoubleSafe(val, dval)) {
                    if (cur.type == "LWPOLYLINE") {
                        cur.lw_verts.push_back({dval, 0.0, cur.elevation, 0.0});
                    } else {
                        cur.x0 = dval;
                        cur.has_x0 = true;
                    }
                }
                break;
            case 20:
                if (ParseDoubleSafe(val, dval)) {
                    if (cur.type == "LWPOLYLINE") {
                        if (!cur.lw_verts.empty()) cur.lw_verts.back().y = dval;
                    } else {
                        cur.y0 = dval;
                        cur.has_y0 = true;
                    }
                }
                break;
            case 30:
                if (ParseDoubleSafe(val, dval)) cur.z0 = dval;
                break;
            case 11:
                if (ParseDoubleSafe(val, dval)) {
                    cur.x1 = dval;
                    cur.has_x1 = true;
                }
                break;
            case 21:
                if (ParseDoubleSafe(val, dval)) {
                    cur.y1 = dval;
                    cur.has_y1 = true;
                }
                break;
            case 31:
                if (ParseDoubleSafe(val, dval)) cur.z1 = dval;
                break;
            case 40:
                if (ParseDoubleSafe(val, dval)) cur.radius = dval;
                break;
            case 42:
                if (ParseDoubleSafe(val, dval)) {
                    if (cur.type == "LWPOLYLINE") {
                        if (!cur.lw_verts.empty()) cur.lw_verts.back().bulge = dval;
                    } else if (cur.type == "VERTEX") {
                        if (cur.lw_verts.empty()) cur.lw_verts.push_back({0, 0, 0, dval});
                        else cur.lw_verts.back().bulge = dval;
                    }
                }
                break;
            case 50:
                if (ParseDoubleSafe(val, dval)) cur.start_angle_deg = dval;
                break;
            case 51:
                if (ParseDoubleSafe(val, dval)) cur.end_angle_deg = dval;
                break;
            default:
                break;
        }
    }

    if (in_entities_section) {
        flush_current_entity();
    }

    if (raw_global_entities.empty()) {
        const std::string err =
            "未在 DXF 模型空间 (ENTITIES) 中解析到有效的 POINT / LINE / PLINE / 3DPOLY / ARC / CIRCLE 图元";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 3. 计算全局大地坐标包围盒，并确定或复用统一工程主 RTC 坐标原点
    BoundingBox3d global_box;
    for (const DxfImportedEntity& ent : raw_global_entities) {
        for (const DxfImportedVertex& v : ent.vertices) {
            global_box.Expand({v.x, v.y, v.z});
        }
    }

    if (!in_out_master_rtc.initialized) {
        const Vec3d center = {
            0.5 * (global_box.min_pt.x + global_box.max_pt.x),
            0.5 * (global_box.min_pt.y + global_box.max_pt.y),
            0.5 * (global_box.min_pt.z + global_box.max_pt.z)
        };
        in_out_master_rtc.origin = {
            std::floor(center.x / 10.0) * 10.0,
            std::floor(center.y / 10.0) * 10.0,
            std::floor(center.z)
        };
        in_out_master_rtc.initialized = true;
    }

    // 4. 将全部实体坐标平移归化至主 RTC 局部坐标系并计算局部包围盒
    const Vec3d rtc = in_out_master_rtc.origin;
    BoundingBox3d local_box;
    for (DxfImportedEntity& ent : raw_global_entities) {
        ent.constant_local_z -= rtc.z;
        for (DxfImportedVertex& v : ent.vertices) {
            v.x -= rtc.x;
            v.y -= rtc.y;
            v.z -= rtc.z;
            local_box.Expand({v.x, v.y, v.z});
        }
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.total_entities_parsed = static_cast<uint32_t>(raw_global_entities.size());
    out_report.rtc_transform = in_out_master_rtc;
    out_report.global_bounds = global_box;
    out_report.local_bounds = local_box;
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();
    out_report.entities = std::move(raw_global_entities);

    GEO_LOG_INFO(
        "[DXF_IMPORT] ASCII DXF 解析导入完成: 共 %u 实体 (点=%u, PLINE=%u, 3DPOLY=%u, 跳过=%u), 耗时 %.2f ms",
        out_report.total_entities_parsed,
        out_report.point_count,
        out_report.pline_count,
        out_report.poly3d_count,
        out_report.skipped_entities,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

