/**
 * @file geo_kernel_c_api.cpp
 * @brief 空间几何内核跨语言扁平 C ABI 生产级完整实现 (v2.7.0)
 *
 * 企业级核心能力与并发架构规范：
 *   1. 【多期动态槽位与工程统一主 RTC 原点自动对齐】：
 *      - 支持任意数量的用户测绘期数槽位 (0, 1, 10, 11, ...) 与系统放坡派生槽位 (2, 3)；
 *      - 无论通过 `.dat` 点云还是 `.sjw` 三角网导入，均自动归算至工程级全局统一主 RTC 原点。
 *   2. 【第二阶段四大工程土方算量引擎全量接入】：
 *      - 精确三棱柱叠加法、并行快速网格微分法、国标方格网法（含任意旋转角与 Marching Squares
 *        零填挖线缓存）、线性工程横断面法（含三维断面折线缓存）及零填挖平衡标高自动试算。
 *   3. 【第三阶段核验分析与行业交付闭环引擎全量接入】：
 *      - 多期实时高程剖面对比（`geo_project_sample_multi_period_profile` + 两段式几何/高程序列读取）：
 *        在共享读锁下对任意多期曲面并发采样，并瞬时写入会话缓存，支持前端 2D 剖面对比窗实时联动；
 *      - 填挖高差 3D 红蓝热力网格（`geo_project_generate_cutfill_heatmap` + 两段式顶点/索引读取）：
 *        并行生成紧凑贴地热力网格与 P05/P95 抗飞点色标统计区间，零冗余上传 GPU 显存；
 *      - 分层 AutoCAD R12 `.dxf` 施工图导出（`geo_project_export_dxf`）：
 *        在共享读锁下原子流式写出原地面 3DFACE、首/计曲线等高线、去重方格网与零填挖线、
 *        路线平面与自动多列排版 2D 横断面大样图集、多级放坡面及用户 CAD 矢量（内置无符号整型
 *        防溢出边界检查，彻底杜绝恶意或损坏索引导致的越界读取）。
 *   4. 【细粒度读写锁并发优化 & 零异常泄漏边界防护】：
 *      - 所有重型只读算量、剖面采样、热力图生成与 DXF 导出均在 `std::shared_lock` 下并发执行，
 *        完全不阻塞三维视口的高频八叉树视锥查询、瓦片读取与鼠标射线拾取；仅在结果落入缓存的
 *        微秒级瞬间短时获取 `std::unique_lock` 移动写入；
 *      - 全部 C ABI 边界均有 `try / catch` 全面兜底并将详尽中文诊断信息输出至控制台与宿主日志。
 */

#include "geo_kernel/geo_kernel_c_api.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <exception>
#include <filesystem>
#include <limits>
#include <memory>
#include <mutex>
#include <new>
#include <shared_mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

#include "geo_kernel/balance_elevation.hpp"
#include "geo_kernel/core_types.hpp"
#include "geo_kernel/dat_parser.hpp"
#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/dxf_exporter.hpp"
#include "geo_kernel/earthwork_calculator.hpp"
#include "geo_kernel/exact_predicates.hpp"
#include "geo_kernel/grid_earthwork.hpp"
#include "geo_kernel/point_octree.hpp"
#include "geo_kernel/section_earthwork.hpp"
#include "geo_kernel/sjw_io.hpp"
#include "geo_kernel/slope_grading.hpp"
#include "geo_kernel/tiled_tin.hpp"
#include "geo_kernel/tin_editor.hpp"
#include "geo_kernel/tin_selection_ops.hpp"
#include "geo_kernel/verification_analysis.hpp"

namespace {

using namespace geo_kernel;

constexpr const char* kGeoKernelVersionString =
    "GeoKernelCore 2.7.0 (C++20 Multi-Period + SJW + Earthwork + Verification & DXF)";

// 单个槽位允许保存的最大全网快照 Undo 层数（防止超大三角网反复整网删面耗尽内存）
constexpr size_t kMaxMeshSnapshotUndoLevels = 16;

// 线程局部最近一次错误诊断文本，确保多线程并发调用时各线程错误信息严格隔离
thread_local std::string g_tls_last_error = "操作成功";

// 跨语言日志回调全局注册表
std::mutex g_log_callback_mutex;
GeoLogCallback g_log_callback = nullptr;
void* g_log_user_data = nullptr;

/**
 * @brief 将内部 StatusCode 映射为 C ABI 状态码枚举
 */
inline GeoStatus ToCStatus(StatusCode code) noexcept {
    return static_cast<GeoStatus>(static_cast<int32_t>(code));
}

/**
 * @brief 记录当前线程错误文本；对需要排查的错误同步输出至内核错误日志与控制台
 */
GeoStatus SetLastError(
    GeoStatus status,
    std::string msg,
    bool log_error_to_console = false,
    const char* api_name = nullptr) noexcept {
    try {
        if (log_error_to_console && status != GEO_STATUS_OK && status != GEO_STATUS_TILE_NOT_FOUND) {
            const std::string full = std::string("[C_API:") +
                                     (api_name != nullptr ? api_name : "unknown") +
                                     "] 失败 (code=" + std::to_string(static_cast<int>(status)) +
                                     "): " + msg;
            GEO_LOG_ERROR("%s", full.c_str());
        }
        g_tls_last_error = std::move(msg);
    } catch (...) {
    }
    return status;
}

GeoStatus SetLastErrorFromResult(
    const OperationResult& res,
    const char* api_name = nullptr) noexcept {
    if (res.IsOk()) {
        return SetLastError(GEO_STATUS_OK, "操作成功");
    }
    return SetLastError(ToCStatus(res.code), res.message, true, api_name);
}

/**
 * @brief 将 UTF-8 C 字符串无损转换为跨平台 std::filesystem::path（严格兼容 C++20）
 */
std::filesystem::path Utf8ToFilesystemPath(const char* utf8_str) {
    if (utf8_str == nullptr) {
        return {};
    }
    const auto* u8_ptr = reinterpret_cast<const char8_t*>(utf8_str);
    return std::filesystem::path(std::u8string_view(u8_ptr));
}

/**
 * @brief 提取源码路径中的纯文件名
 */
std::string_view ExtractBaseFileName(const char* file_path) noexcept {
    if (file_path == nullptr) {
        return "unknown";
    }
    std::string_view sv(file_path);
    const size_t pos = sv.find_last_of("/\\");
    return (pos == std::string_view::npos) ? sv : sv.substr(pos + 1);
}

/**
 * @brief 判断槽位编号是否为系统保留的放坡派生槽位（槽位 2=放坡设计面，槽位 3=缝合完整地形）
 */
inline bool IsSystemDerivedSlot(int32_t slot_id) noexcept {
    return slot_id == GEO_SURFACE_GRADING_DESIGN_ONLY ||
           slot_id == GEO_SURFACE_GRADING_MERGED_TERRAIN;
}

/**
 * @brief 将 C ABI 扁平三维坐标数组 [x0,y0,z0,x1,y1,z1,...] 转换为 Vec3d 序列
 */
std::vector<Vec3d> UnpackVec3Array(const double* xyz_array, uint32_t point_count) {
    std::vector<Vec3d> out;
    if (xyz_array == nullptr || point_count == 0) {
        return out;
    }
    out.reserve(point_count);
    for (uint32_t i = 0; i < point_count; ++i) {
        const size_t base = static_cast<size_t>(i) * 3u;
        out.emplace_back(xyz_array[base], xyz_array[base + 1], xyz_array[base + 2]);
    }
    return out;
}

/**
 * @brief 将内部土方算量报告填充至 C ABI 摘要结构体
 */
void FillEarthworkSummary(const EarthworkReport& src, GeoEarthworkSummary& dst) noexcept {
    dst.cut_volume_m3 = src.cut_volume_m3;
    dst.fill_volume_m3 = src.fill_volume_m3;
    dst.net_volume_m3 = src.net_volume_m3;
    dst.total_overlap_area_m2 = src.total_overlap_area_m2;
    dst.cut_area_m2 = src.cut_area_m2;
    dst.fill_area_m2 = src.fill_area_m2;
    dst.zero_area_m2 = src.zero_area_m2;
    dst.max_cut_depth_m = src.max_cut_depth_m;
    dst.max_fill_height_m = src.max_fill_height_m;
    dst.intersected_prisms = src.intersected_prisms;
    dst.elapsed_seconds = src.elapsed_seconds;
}

/**
 * @brief 多线程并行平移点云数组至统一工程主 RTC 坐标原点
 */
void ShiftPointsToMasterRtc(std::vector<SurveyPoint>& points, const Vec3d& delta) {
    if (points.empty()) {
        return;
    }
    if (std::abs(delta.x) <= 1e-12 && std::abs(delta.y) <= 1e-12 && std::abs(delta.z) <= 1e-12) {
        return;
    }
    const size_t n = points.size();
    const unsigned int hw = std::thread::hardware_concurrency();
    const size_t num_threads = (n >= 200000 && hw > 1) ? static_cast<size_t>(hw) : 1;
    if (num_threads <= 1) {
        for (auto& pt : points) {
            pt.x += delta.x;
            pt.y += delta.y;
            pt.z += delta.z;
        }
        return;
    }
    std::vector<std::thread> workers;
    workers.reserve(num_threads);
    const size_t chunk = (n + num_threads - 1) / num_threads;
    for (size_t t = 0; t < num_threads; ++t) {
        const size_t begin_idx = t * chunk;
        if (begin_idx >= n) break;
        const size_t end_idx = (std::min)(n, begin_idx + chunk);
        workers.emplace_back([&points, begin_idx, end_idx, delta]() {
            for (size_t i = begin_idx; i < end_idx; ++i) {
                points[i].x += delta.x;
                points[i].y += delta.y;
                points[i].z += delta.z;
            }
        });
    }
    for (auto& w : workers) {
        if (w.joinable()) {
            w.join();
        }
    }
}

/**
 * @brief 三角网轻量级全网快照（用于批量删面/清网的可逆 Undo/Redo 恢复）
 */
struct TinMeshSnapshotData {
    bool valid = false;
    double tile_size = 128.0;
    std::vector<TinVertex> vertices;
    std::vector<TinTriangle> active_triangles;
};

TinMeshSnapshotData CaptureTinMeshSnapshot(const TiledTinSurface& tin) {
    TinMeshSnapshotData snap;
    snap.valid = tin.IsValid();
    snap.tile_size = tin.TileSize();
    if (!snap.valid) {
        return snap;
    }
    snap.vertices = tin.Vertices();
    const auto& src_tris = tin.Triangles();
    snap.active_triangles.reserve(static_cast<size_t>(tin.ActiveTriangleCount()));
    for (const TinTriangle& t : src_tris) {
        if (t.is_active) {
            snap.active_triangles.push_back(t);
        }
    }
    return snap;
}

OperationResult RestoreTinMeshSnapshot(const TinMeshSnapshotData& snap, TiledTinSurface& tin) {
    if (!snap.valid || snap.active_triangles.empty()) {
        tin.Clear();
        return OperationResult::Ok();
    }
    std::vector<TinVertex> verts_copy = snap.vertices;
    std::vector<TinTriangle> tris_copy = snap.active_triangles;
    return tin.BuildFromCustomMesh(std::move(verts_copy), std::move(tris_copy), snap.tile_size);
}

enum class HistoryEntryKind : uint8_t {
    kEditorDelta = 0,
    kMeshSnapshot = 1
};

struct HybridHistoryEntry {
    HistoryEntryKind kind = HistoryEntryKind::kEditorDelta;
    std::string description;
    TinMeshSnapshotData before_mesh;
    TinMeshSnapshotData after_mesh;
};

/**
 * @brief 单个测绘期数或系统派生地形槽位的完整运行态上下文
 */
struct SurfaceSlotData {
    std::vector<SurveyPoint> points;
    std::vector<std::string> code_dict;
    DatParseStats dat_stats;
    RtcTransform rtc_transform;
    PointCloudOctree octree;
    TiledTinSurface tin;
    std::unique_ptr<TinTopologyEditor> editor;

    std::vector<HybridHistoryEntry> undo_timeline;
    std::vector<HybridHistoryEntry> redo_timeline;

    SurfaceSlotData() {
        editor = std::make_unique<TinTopologyEditor>(tin, 64);
    }

    void ClearAllHistory() noexcept {
        if (editor) {
            editor->ClearHistory();
        }
        undo_timeline.clear();
        redo_timeline.clear();
    }

    void RecordEditorDeltaOp(const char* desc) {
        redo_timeline.clear();
        HybridHistoryEntry entry;
        entry.kind = HistoryEntryKind::kEditorDelta;
        entry.description = (desc != nullptr) ? desc : "拓扑编辑";
        undo_timeline.push_back(std::move(entry));

        if (editor) {
            size_t delta_count = 0;
            for (const auto& e : undo_timeline) {
                if (e.kind == HistoryEntryKind::kEditorDelta) {
                    ++delta_count;
                }
            }
            while (delta_count > editor->UndoCount()) {
                auto it = std::find_if(
                    undo_timeline.begin(),
                    undo_timeline.end(),
                    [](const HybridHistoryEntry& e) {
                        return e.kind == HistoryEntryKind::kEditorDelta;
                    });
                if (it != undo_timeline.end()) {
                    undo_timeline.erase(it);
                    --delta_count;
                } else {
                    break;
                }
            }
        }
    }

    void RecordMeshSnapshotOp(
        std::string desc,
        TinMeshSnapshotData&& before_snap,
        TinMeshSnapshotData&& after_snap) {
        if (editor) {
            editor->ClearHistory();
        }
        undo_timeline.erase(
            std::remove_if(
                undo_timeline.begin(),
                undo_timeline.end(),
                [](const HybridHistoryEntry& e) {
                    return e.kind == HistoryEntryKind::kEditorDelta;
                }),
            undo_timeline.end());
        redo_timeline.clear();

        HybridHistoryEntry entry;
        entry.kind = HistoryEntryKind::kMeshSnapshot;
        entry.description = std::move(desc);
        entry.before_mesh = std::move(before_snap);
        entry.after_mesh = std::move(after_snap);
        undo_timeline.push_back(std::move(entry));

        size_t snap_count = 0;
        for (const auto& e : undo_timeline) {
            if (e.kind == HistoryEntryKind::kMeshSnapshot) {
                ++snap_count;
            }
        }
        while (snap_count > kMaxMeshSnapshotUndoLevels) {
            auto it = std::find_if(
                undo_timeline.begin(),
                undo_timeline.end(),
                [](const HybridHistoryEntry& e) {
                    return e.kind == HistoryEntryKind::kMeshSnapshot;
                });
            if (it != undo_timeline.end()) {
                undo_timeline.erase(it);
                --snap_count;
            } else {
                break;
            }
        }
    }

    [[nodiscard]] bool CanUndo() const noexcept {
        return !undo_timeline.empty();
    }

    [[nodiscard]] bool CanRedo() const noexcept {
        return !redo_timeline.empty();
    }

    void ResetDerivedGeometry() {
        octree.Clear();
        tin.Clear();
        ClearAllHistory();
    }
};

}  // namespace

// ==============================================================================
// 0. 工程上下文不透明结构体完整定义（含第二、三阶段全量分析与出图缓存）
// ==============================================================================
struct GeoProjectOpaque {
    mutable std::shared_mutex rw_mutex;
    geo_kernel::RtcTransform master_rtc;
    int32_t next_dynamic_slot_id = GEO_SURFACE_USER_PERIOD_START;
    std::unordered_map<int32_t, std::unique_ptr<SurfaceSlotData>> slots;

    // 第二阶段：最近一次方格网法与横断面法算量明细缓存（兼供第三阶段 DXF 与 Excel 导出直读）
    geo_kernel::GridEarthworkReport last_grid_earthwork_report;
    geo_kernel::SectionEarthworkReport last_section_earthwork_report;

    // 第三阶段：最近一次多期实时剖面对比报告与填挖高差 3D 红蓝热力网格缓存
    geo_kernel::MultiPeriodProfileReport last_profile_report;
    geo_kernel::CutFillHeatmapMesh last_heatmap_mesh;

    const SurfaceSlotData* FindSlot(int32_t slot_id) const noexcept {
        auto it = slots.find(slot_id);
        return (it != slots.end()) ? it->second.get() : nullptr;
    }

    SurfaceSlotData* FindSlotMut(int32_t slot_id) noexcept {
        auto it = slots.find(slot_id);
        return (it != slots.end()) ? it->second.get() : nullptr;
    }

    SurfaceSlotData& GetOrCreateSlot(int32_t slot_id) {
        auto& ptr = slots[slot_id];
        if (!ptr) {
            ptr = std::make_unique<SurfaceSlotData>();
            ptr->rtc_transform = master_rtc;
        }
        return *ptr;
    }

    bool HasAnyLoadedUserPeriod() const noexcept {
        for (const auto& kv : slots) {
            if (IsSystemDerivedSlot(kv.first) || !kv.second) {
                continue;
            }
            if (!kv.second->points.empty() || kv.second->tin.IsValid()) {
                return true;
            }
        }
        return false;
    }

    void ClearAllAnalysisCaches() noexcept {
        last_grid_earthwork_report = geo_kernel::GridEarthworkReport{};
        last_section_earthwork_report = geo_kernel::SectionEarthworkReport{};
        last_profile_report = geo_kernel::MultiPeriodProfileReport{};
        last_heatmap_mesh = geo_kernel::CutFillHeatmapMesh{};
    }
};

// ==============================================================================
// 1. 内核跨模块统一结构化日志实现
// ==============================================================================
namespace geo_kernel::detail {

void WriteKernelLog(
    int32_t level,
    const char* file_path,
    int line_no,
    const char* func_name,
    std::string_view message) noexcept {
    try {
        GeoLogCallback cb = nullptr;
        void* ud = nullptr;
        {
            std::lock_guard<std::mutex> lock(g_log_callback_mutex);
            cb = g_log_callback;
            ud = g_log_user_data;
        }

        const std::string_view base_file = ExtractBaseFileName(file_path);
        std::string loc;
        loc.reserve(base_file.size() + 48);
        loc.append(base_file);
        loc.push_back(':');
        loc.append(std::to_string(line_no));
        if (func_name != nullptr && func_name[0] != '\0') {
            loc.append(" ");
            loc.append(func_name);
        }

        std::string msg_str(message);

        if (cb != nullptr) {
            cb(level, "GeoKernelCore", loc.c_str(), msg_str.c_str(), ud);
            return;
        }

        if (level >= GEO_LOG_LEVEL_WARN) {
            const char* lv_tag = (level >= GEO_LOG_LEVEL_ERROR) ? "ERROR" : "WARN";
            std::string line = std::string("[") + lv_tag + "] [" + loc + "] " + msg_str + "\n";
            WriteDiagnosticToConsole(line);
        }
    } catch (...) {
    }
}

}  // namespace geo_kernel::detail

// ==============================================================================
// 2. 扁平 C ABI 全量接口实现 (v2.7.0)
// ==============================================================================
extern "C" {

GEO_C_API const char* geo_get_version(void) {
    return kGeoKernelVersionString;
}

GEO_C_API const char* geo_get_last_error(void) {
    return g_tls_last_error.c_str();
}

GEO_C_API void geo_set_log_callback(GeoLogCallback callback, void* user_data) {
    std::lock_guard<std::mutex> lock(g_log_callback_mutex);
    g_log_callback = callback;
    g_log_user_data = user_data;
}

GEO_C_API void geo_install_crash_diagnostics(void) {
    InstallGlobalCrashDiagnostics();
}

GEO_C_API GeoProjectHandle geo_project_create(void) {
    try {
        InstallGlobalCrashDiagnostics();
        ExactPredicates::Initialize();
        auto* project = new GeoProjectOpaque();
        SetLastError(GEO_STATUS_OK, "工程上下文创建成功");
        GEO_LOG_INFO("已创建 GeoProjectOpaque 多期工程会话上下文 (v2.7.0)");
        return project;
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "创建工程会话失败：内存不足");
        SetLastError(GEO_STATUS_OUT_OF_MEMORY, "创建工程会话失败：内存不足");
        return nullptr;
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("创建工程会话异常: ") + ex.what());
        SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("创建工程会话异常: ") + ex.what());
        return nullptr;
    } catch (...) {
        GEO_REPORT_DETAILED_ERROR("C_API", "创建工程会话发生未知异常");
        SetLastError(GEO_STATUS_INTERNAL_ERROR, "创建工程会话发生未知异常");
        return nullptr;
    }
}

GEO_C_API void geo_project_destroy(GeoProjectHandle handle) {
    if (handle == nullptr) {
        return;
    }
    try {
        delete handle;
    } catch (...) {
    }
}

GEO_C_API GeoStatus geo_project_create_period_slot(
    GeoProjectHandle handle,
    int32_t* out_slot_id) {
    if (handle == nullptr || out_slot_id == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄或输出槽位指针为空",
            true,
            __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        int32_t allocated_id = -1;

        if (handle->slots.find(GEO_SURFACE_PERIOD_1_ORIGINAL) == handle->slots.end()) {
            allocated_id = GEO_SURFACE_PERIOD_1_ORIGINAL;
        } else if (handle->slots.find(GEO_SURFACE_PERIOD_2_TARGET) == handle->slots.end()) {
            allocated_id = GEO_SURFACE_PERIOD_2_TARGET;
        } else {
            int32_t candidate = (std::max)(handle->next_dynamic_slot_id,
                                           static_cast<int32_t>(GEO_SURFACE_USER_PERIOD_START));
            while (IsSystemDerivedSlot(candidate) ||
                   handle->slots.find(candidate) != handle->slots.end()) {
                ++candidate;
                if (candidate >= INT32_MAX - 1) {
                    return SetLastError(
                        GEO_STATUS_INTERNAL_ERROR, "动态期数槽位编号已耗尽", true, __func__);
                }
            }
            allocated_id = candidate;
            handle->next_dynamic_slot_id = candidate + 1;
        }

        handle->GetOrCreateSlot(allocated_id);
        *out_slot_id = allocated_id;
        GEO_LOG_INFO("已动态分配新测绘期数槽位: slot=%d", allocated_id);
        return SetLastError(GEO_STATUS_OK, "分配新期数槽位成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "分配新期数槽位失败：内存不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "分配新期数槽位失败：内存不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("分配新期数槽位异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("分配新期数槽位异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_remove_slot(
    GeoProjectHandle handle,
    int32_t surface_slot) {
    if (handle == nullptr || surface_slot < 0) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄为空或槽位编号小于 0",
            true,
            __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        auto it = handle->slots.find(surface_slot);
        if (it == handle->slots.end()) {
            return SetLastError(GEO_STATUS_TILE_NOT_FOUND, "指定的期数槽位不存在或已释放");
        }
        handle->slots.erase(it);

        if (!IsSystemDerivedSlot(surface_slot) && !handle->HasAnyLoadedUserPeriod()) {
            handle->master_rtc = RtcTransform{};
            handle->slots.erase(GEO_SURFACE_GRADING_DESIGN_ONLY);
            handle->slots.erase(GEO_SURFACE_GRADING_MERGED_TERRAIN);
            handle->ClearAllAnalysisCaches();
            GEO_LOG_INFO("所有用户测绘期数已清空，已重置工程主 RTC 原点及分析缓存");
        } else {
            GEO_LOG_INFO("已安全卸载并释放槽位内存: slot=%d", surface_slot);
        }
        return SetLastError(GEO_STATUS_OK, "卸载指定槽位成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("卸载槽位异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("卸载槽位异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_clear_all_periods(GeoProjectHandle handle) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        handle->slots.clear();
        handle->master_rtc = RtcTransform{};
        handle->next_dynamic_slot_id = GEO_SURFACE_USER_PERIOD_START;
        handle->ClearAllAnalysisCaches();
        GEO_LOG_INFO("已清空全部工程期数、算量/核验缓存与派生数据并重置主 RTC 原点");
        return SetLastError(GEO_STATUS_OK, "清空全部期数成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("清空工程期数异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("清空工程期数异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_list_slots(
    GeoProjectHandle handle,
    int32_t* out_slot_ids,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄或输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        std::vector<int32_t> sorted_ids;
        sorted_ids.reserve(handle->slots.size());
        for (const auto& kv : handle->slots) {
            sorted_ids.push_back(kv.first);
        }
        std::sort(sorted_ids.begin(), sorted_ids.end());

        *out_count = static_cast<uint32_t>(sorted_ids.size());
        if (out_slot_ids == nullptr || capacity == 0) {
            return SetLastError(GEO_STATUS_OK, "查询活跃槽位数量成功");
        }
        const uint32_t copy_n = (std::min)(capacity, *out_count);
        for (uint32_t i = 0; i < copy_n; ++i) {
            out_slot_ids[i] = sorted_ids[i];
        }
        return SetLastError(GEO_STATUS_OK, "枚举活跃槽位成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("枚举活跃槽位异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("枚举活跃槽位异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_master_rtc(
    GeoProjectHandle handle,
    double out_rtc_origin[3],
    bool* out_initialized) {
    if (handle == nullptr || out_rtc_origin == nullptr || out_initialized == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        *out_initialized = handle->master_rtc.initialized;
        out_rtc_origin[0] = handle->master_rtc.origin.x;
        out_rtc_origin[1] = handle->master_rtc.origin.y;
        out_rtc_origin[2] = handle->master_rtc.origin.z;
        return SetLastError(GEO_STATUS_OK, "获取工程主 RTC 原点成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("获取主 RTC 原点异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("获取主 RTC 原点异常: ") + ex.what());
    }
}

GEO_C_API GeoDatLoadParams geo_default_dat_load_params(void) {
    GeoDatLoadParams p{};
    p.coord_order = GEO_COORD_SURVEYING_YXZ;
    p.thread_count = 0;
    p.enable_elevation_filter = true;
    p.min_valid_elevation = -500.0;
    p.max_valid_elevation = 9000.0;
    p.filter_zero_coordinates = true;
    return p;
}

GEO_C_API GeoStatus geo_project_load_dat(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    const GeoDatLoadParams* params,
    GeoProgressCallback progress_cb,
    void* user_data,
    GeoDatSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0') {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄或文件路径为空", true, __func__);
    }
    if (surface_slot < 0 || IsSystemDerivedSlot(surface_slot)) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "非法目标槽位号：不能将 .dat 导入负槽位或系统放坡保留槽位 (2/3)",
            true,
            __func__);
    }

    try {
        const GeoDatLoadParams effective_params =
            (params != nullptr) ? *params : geo_default_dat_load_params();

        DatParseOptions parse_opts;
        parse_opts.coord_order = static_cast<CoordinateOrder>(effective_params.coord_order);
        parse_opts.thread_count = effective_params.thread_count;
        parse_opts.enable_elevation_filter = effective_params.enable_elevation_filter;
        parse_opts.min_valid_elevation = effective_params.min_valid_elevation;
        parse_opts.max_valid_elevation = effective_params.max_valid_elevation;
        parse_opts.filter_zero_coordinates = effective_params.filter_zero_coordinates;
        if (progress_cb != nullptr) {
            parse_opts.progress_callback = [progress_cb, user_data](double prog, uint64_t pts) -> bool {
                return progress_cb(prog, pts, user_data);
            };
        }

        std::vector<SurveyPoint> parsed_points;
        std::vector<std::string> parsed_code_dict;
        DatParseStats parsed_stats;

        DatPointCloudParser parser;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);
        const OperationResult parse_res = parser.ParseFile(
            fs_path, parse_opts, parsed_points, parsed_code_dict, parsed_stats);
        if (!parse_res.IsOk()) {
            return SetLastErrorFromResult(parse_res, __func__);
        }

        {
            std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);

            if (!handle->master_rtc.initialized) {
                handle->master_rtc = parsed_stats.rtc_transform;
                GEO_LOG_INFO(
                    "已锁定工程全局主 RTC 坐标原点: E=%.1f, N=%.1f, H=%.1f (由槽位 %d 初始化)",
                    handle->master_rtc.origin.x,
                    handle->master_rtc.origin.y,
                    handle->master_rtc.origin.z,
                    surface_slot);
            } else {
                const Vec3d rtc_delta =
                    parsed_stats.rtc_transform.origin - handle->master_rtc.origin;
                if (rtc_delta.LengthSquared() > 1e-12) {
                    ShiftPointsToMasterRtc(parsed_points, rtc_delta);
                }
                parsed_stats.rtc_transform = handle->master_rtc;
                parsed_stats.local_bounds.min_pt =
                    parsed_stats.global_bounds.min_pt - handle->master_rtc.origin;
                parsed_stats.local_bounds.max_pt =
                    parsed_stats.global_bounds.max_pt - handle->master_rtc.origin;
            }

            SurfaceSlotData& slot_data = handle->GetOrCreateSlot(surface_slot);
            slot_data.ResetDerivedGeometry();
            slot_data.points = std::move(parsed_points);
            slot_data.code_dict = std::move(parsed_code_dict);
            slot_data.dat_stats = parsed_stats;
            slot_data.rtc_transform = handle->master_rtc;
        }

        if (out_summary != nullptr) {
            out_summary->file_bytes = parsed_stats.file_bytes;
            out_summary->total_lines_scanned = parsed_stats.total_lines_scanned;
            out_summary->valid_points = parsed_stats.valid_points;
            out_summary->skipped_lines = parsed_stats.skipped_empty_or_comment;
            out_summary->malformed_lines = parsed_stats.malformed_lines;
            out_summary->filtered_outliers = parsed_stats.filtered_outliers;
            out_summary->elapsed_seconds = parsed_stats.elapsed_seconds;
            out_summary->throughput_mpts_per_sec = parsed_stats.throughput_mpts_per_sec;

            out_summary->rtc_origin[0] = parsed_stats.rtc_transform.origin.x;
            out_summary->rtc_origin[1] = parsed_stats.rtc_transform.origin.y;
            out_summary->rtc_origin[2] = parsed_stats.rtc_transform.origin.z;

            out_summary->global_min[0] = parsed_stats.global_bounds.min_pt.x;
            out_summary->global_min[1] = parsed_stats.global_bounds.min_pt.y;
            out_summary->global_min[2] = parsed_stats.global_bounds.min_pt.z;
            out_summary->global_max[0] = parsed_stats.global_bounds.max_pt.x;
            out_summary->global_max[1] = parsed_stats.global_bounds.max_pt.y;
            out_summary->global_max[2] = parsed_stats.global_bounds.max_pt.z;

            out_summary->local_min[0] = parsed_stats.local_bounds.min_pt.x;
            out_summary->local_min[1] = parsed_stats.local_bounds.min_pt.y;
            out_summary->local_min[2] = parsed_stats.local_bounds.min_pt.z;
            out_summary->local_max[0] = parsed_stats.local_bounds.max_pt.x;
            out_summary->local_max[1] = parsed_stats.local_bounds.max_pt.y;
            out_summary->local_max[2] = parsed_stats.local_bounds.max_pt.z;
        }

        return SetLastError(GEO_STATUS_OK, "点云导入与统一坐标归化成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "点云导入失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "点云导入失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("点云导入异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("点云导入异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_load_sjw(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    double tile_size,
    GeoSjwImportSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0') {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄或 SJW 文件路径为空", true, __func__);
    }
    if (surface_slot < 0 || IsSystemDerivedSlot(surface_slot)) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "非法目标槽位号：不能将 .sjw 导入负槽位或系统放坡保留槽位 (2/3)",
            true,
            __func__);
    }

    try {
        const double safe_tile = (tile_size > 1.0) ? tile_size : 128.0;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);

        RtcTransform working_rtc;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            working_rtc = handle->master_rtc;
        }

        std::vector<SurveyPoint> parsed_points;
        TiledTinSurface parsed_tin;
        DatParseStats parsed_dat_stats;
        SjwImportStats parsed_sjw_stats;

        SjwFileIo sjw_io;
        const OperationResult import_res = sjw_io.ImportFile(
            fs_path,
            working_rtc,
            safe_tile,
            parsed_points,
            parsed_tin,
            parsed_dat_stats,
            parsed_sjw_stats);
        if (!import_res.IsOk()) {
            return SetLastErrorFromResult(import_res, __func__);
        }

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            if (!handle->master_rtc.initialized) {
                handle->master_rtc = working_rtc;
                GEO_LOG_INFO(
                    "已锁定工程全局主 RTC 坐标原点: E=%.1f, N=%.1f, H=%.1f (由 SJW 槽位 %d 初始化)",
                    handle->master_rtc.origin.x,
                    handle->master_rtc.origin.y,
                    handle->master_rtc.origin.z,
                    surface_slot);
            } else {
                const Vec3d rtc_delta = working_rtc.origin - handle->master_rtc.origin;
                if (rtc_delta.LengthSquared() > 1e-12) {
                    ShiftPointsToMasterRtc(parsed_points, rtc_delta);
                    std::vector<TinVertex> shifted_verts = parsed_tin.Vertices();
                    for (auto& v : shifted_verts) {
                        v.x += rtc_delta.x;
                        v.y += rtc_delta.y;
                        v.z += rtc_delta.z;
                    }
                    std::vector<TinTriangle> copied_tris = parsed_tin.Triangles();
                    const OperationResult fix_res = parsed_tin.BuildFromCustomMesh(
                        std::move(shifted_verts), std::move(copied_tris), safe_tile);
                    if (!fix_res.IsOk()) {
                        return SetLastErrorFromResult(fix_res, __func__);
                    }
                    parsed_sjw_stats.rtc_transform = handle->master_rtc;
                    parsed_sjw_stats.local_bounds.min_pt =
                        parsed_sjw_stats.global_bounds.min_pt - handle->master_rtc.origin;
                    parsed_sjw_stats.local_bounds.max_pt =
                        parsed_sjw_stats.global_bounds.max_pt - handle->master_rtc.origin;
                    parsed_dat_stats.rtc_transform = handle->master_rtc;
                    parsed_dat_stats.local_bounds = parsed_sjw_stats.local_bounds;
                }
            }

            SurfaceSlotData& slot_data = handle->GetOrCreateSlot(surface_slot);
            slot_data.ResetDerivedGeometry();
            slot_data.points = std::move(parsed_points);
            slot_data.code_dict.assign(1, "");
            slot_data.dat_stats = parsed_dat_stats;
            slot_data.rtc_transform = handle->master_rtc;
            slot_data.tin = std::move(parsed_tin);
        }

        if (out_summary != nullptr) {
            out_summary->file_bytes = parsed_sjw_stats.file_bytes;
            out_summary->raw_triangles_read = parsed_sjw_stats.raw_triangles_read;
            out_summary->valid_triangles = parsed_sjw_stats.valid_triangles;
            out_summary->skipped_degenerate_triangles = parsed_sjw_stats.skipped_degenerate_triangles;
            out_summary->unique_vertices = parsed_sjw_stats.unique_vertices;
            out_summary->total_tiles = parsed_sjw_stats.total_tiles;
            out_summary->elapsed_seconds = parsed_sjw_stats.elapsed_seconds;

            out_summary->rtc_origin[0] = parsed_sjw_stats.rtc_transform.origin.x;
            out_summary->rtc_origin[1] = parsed_sjw_stats.rtc_transform.origin.y;
            out_summary->rtc_origin[2] = parsed_sjw_stats.rtc_transform.origin.z;

            out_summary->global_min[0] = parsed_sjw_stats.global_bounds.min_pt.x;
            out_summary->global_min[1] = parsed_sjw_stats.global_bounds.min_pt.y;
            out_summary->global_min[2] = parsed_sjw_stats.global_bounds.min_pt.z;
            out_summary->global_max[0] = parsed_sjw_stats.global_bounds.max_pt.x;
            out_summary->global_max[1] = parsed_sjw_stats.global_bounds.max_pt.y;
            out_summary->global_max[2] = parsed_sjw_stats.global_bounds.max_pt.z;

            out_summary->local_min[0] = parsed_sjw_stats.local_bounds.min_pt.x;
            out_summary->local_min[1] = parsed_sjw_stats.local_bounds.min_pt.y;
            out_summary->local_min[2] = parsed_sjw_stats.local_bounds.min_pt.z;
            out_summary->local_max[0] = parsed_sjw_stats.local_bounds.max_pt.x;
            out_summary->local_max[1] = parsed_sjw_stats.local_bounds.max_pt.y;
            out_summary->local_max[2] = parsed_sjw_stats.local_bounds.max_pt.z;
        }

        return SetLastError(GEO_STATUS_OK, "SJW 三角网无损导入成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "SJW 导入失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "SJW 导入失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("SJW 导入异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("SJW 导入异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_export_sjw(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    GeoSjwExportSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0') {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄或导出路径为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            return SetLastError(
                GEO_STATUS_EMPTY_DATASET,
                "目标槽位当前没有可导出的有效三角网数据",
                true,
                __func__);
        }

        SjwFileIo sjw_io;
        SjwExportStats stats;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);
        const OperationResult export_res =
            sjw_io.ExportFile(fs_path, slot_data->tin, slot_data->rtc_transform, stats);
        if (!export_res.IsOk()) {
            return SetLastErrorFromResult(export_res, __func__);
        }

        if (out_summary != nullptr) {
            out_summary->exported_triangles = stats.exported_triangles;
            out_summary->exported_vertices = stats.exported_vertices;
            out_summary->bytes_written = stats.bytes_written;
            out_summary->elapsed_seconds = stats.elapsed_seconds;
        }
        return SetLastError(GEO_STATUS_OK, "SJW 三角网无损导出成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("SJW 导出异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("SJW 导出异常: ") + ex.what());
    }
}

GEO_C_API GeoOctreeParams geo_default_octree_params(void) {
    GeoOctreeParams p{};
    p.max_depth = 10;
    p.max_points_per_leaf = 16384;
    p.max_lod_points_per_node = 8192;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_build_octree(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoOctreeParams* params,
    GeoOctreeSummary* out_summary) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || slot_data->points.empty()) {
            return SetLastError(
                GEO_STATUS_EMPTY_DATASET, "目标槽位尚未导入有效点云，无法构建八叉树", true, __func__);
        }

        const GeoOctreeParams effective = (params != nullptr) ? *params : geo_default_octree_params();
        OctreeBuildOptions opts;
        opts.max_depth = (effective.max_depth > 0) ? effective.max_depth : 10;
        opts.max_points_per_leaf =
            (effective.max_points_per_leaf > 0) ? effective.max_points_per_leaf : 16384;
        opts.max_lod_points_per_node =
            (effective.max_lod_points_per_node > 0) ? effective.max_lod_points_per_node : 8192;
        opts.thread_count = effective.thread_count;

        OctreeBuildStats stats;
        const OperationResult res = slot_data->octree.Build(
            slot_data->points, slot_data->dat_stats.local_bounds, opts, stats);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        if (out_summary != nullptr) {
            out_summary->total_points = stats.total_points;
            out_summary->total_nodes = stats.total_nodes;
            out_summary->leaf_nodes = stats.leaf_nodes;
            out_summary->max_reached_depth = stats.max_reached_depth;
            out_summary->elapsed_seconds = stats.elapsed_seconds;
        }
        return SetLastError(GEO_STATUS_OK, "点云八叉树构建成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "构建八叉树失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "构建八叉树失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("构建八叉树异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("构建八叉树异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_query_visible_octree_nodes(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoCameraQuery* query,
    uint32_t* out_node_ids,
    uint32_t capacity,
    uint32_t* out_node_count,
    uint64_t* out_estimated_points) {
    if (handle == nullptr || query == nullptr || out_node_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或查询指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->octree.IsBuilt()) {
            *out_node_count = 0;
            if (out_estimated_points != nullptr) {
                *out_estimated_points = 0;
            }
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位八叉树尚未构建完成");
        }

        CameraViewParams view;
        view.camera_local_pos = {
            query->camera_local_pos[0],
            query->camera_local_pos[1],
            query->camera_local_pos[2]
        };
        for (int i = 0; i < 6; ++i) {
            for (int j = 0; j < 4; ++j) {
                view.frustum_planes[i][j] = query->frustum_planes[i][j];
            }
        }
        view.viewport_height_px = (std::max)(1.0, query->viewport_height_px);
        view.fov_y_radians = (std::max)(0.05, query->fov_y_radians);
        view.sse_threshold_px = (std::max)(0.25, query->sse_threshold_px);
        view.max_point_budget = query->max_point_budget;
        view.enable_frustum_culling = query->enable_frustum_culling;

        std::vector<uint32_t> visible_ids;
        uint64_t est_pts = 0;
        slot_data->octree.QueryVisibleNodes(view, visible_ids, est_pts);

        *out_node_count = static_cast<uint32_t>(visible_ids.size());
        if (out_estimated_points != nullptr) {
            *out_estimated_points = est_pts;
        }
        if (out_node_ids != nullptr && capacity > 0 && !visible_ids.empty()) {
            const uint32_t copy_n = (std::min)(capacity, *out_node_count);
            std::memcpy(out_node_ids, visible_ids.data(), static_cast<size_t>(copy_n) * sizeof(uint32_t));
        }
        return SetLastError(GEO_STATUS_OK, "八叉树视锥体 LOD 查询成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("八叉树视锥查询异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("八叉树视锥查询异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_fetch_octree_node_gpu_packet(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t node_id,
    uint8_t* out_buffer,
    size_t buffer_capacity,
    size_t* out_byte_size) {
    if (handle == nullptr || out_byte_size == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出长度指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->octree.IsBuilt()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位八叉树尚未构建完成");
        }

        std::vector<uint8_t> packet;
        const OperationResult res = slot_data->octree.SerializeNodeToGpuPacket(
            node_id, slot_data->points, slot_data->rtc_transform, packet);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        *out_byte_size = packet.size();
        if (out_buffer == nullptr || buffer_capacity == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回点云数据包所需字节长度");
        }
        if (buffer_capacity < packet.size()) {
            return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "接收缓冲区容量不足", true, __func__);
        }
        if (!packet.empty()) {
            std::memcpy(out_buffer, packet.data(), packet.size());
        }
        return SetLastError(GEO_STATUS_OK, "获取点云八叉树 GPU 数据包成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "打包八叉树节点失败：内存不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "打包八叉树节点失败：内存不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("获取点云数据包异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("获取点云数据包异常: ") + ex.what());
    }
}

GEO_C_API GeoTinParams geo_default_tin_params(void) {
    GeoTinParams p{};
    p.decimation_grid_size = 0.0;
    p.tile_size = 128.0;
    p.max_edge_length = 0.0;
    return p;
}

GEO_C_API GeoStatus geo_project_build_tin(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoTinParams* params,
    GeoProgressCallback progress_cb,
    void* user_data,
    GeoTinSummary* out_summary) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || slot_data->points.empty()) {
            return SetLastError(
                GEO_STATUS_EMPTY_DATASET, "目标槽位尚未导入有效点云，无法构建三角网", true, __func__);
        }

        const GeoTinParams effective = (params != nullptr) ? *params : geo_default_tin_params();
        TinBuildOptions opts;
        opts.decimation_grid_size = (std::max)(0.0, effective.decimation_grid_size);
        opts.tile_size = (effective.tile_size > 1.0) ? effective.tile_size : 128.0;
        opts.max_edge_length = (std::max)(0.0, effective.max_edge_length);
        if (progress_cb != nullptr) {
            opts.progress_callback = [progress_cb, user_data](double prog, uint64_t done) -> bool {
                return progress_cb(prog, done, user_data);
            };
        }

        TinBuildStats stats;
        const OperationResult res = slot_data->tin.BuildFromPoints(slot_data->points, opts, stats);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }
        slot_data->ClearAllHistory();

        if (out_summary != nullptr) {
            out_summary->input_points = stats.input_points;
            out_summary->deduplicated_points = stats.deduplicated_points;
            out_summary->decimated_points = stats.decimated_points;
            out_summary->tin_vertices = stats.tin_vertices;
            out_summary->tin_triangles = stats.tin_triangles;
            out_summary->total_tiles = stats.total_tiles;
            out_summary->elapsed_seconds = stats.elapsed_seconds;
        }
        return SetLastError(GEO_STATUS_OK, "分块 Delaunay 三角网构建成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "构建三角网失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "构建三角网失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("构建三角网异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("构建三角网异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_query_elevation(
    GeoProjectHandle handle,
    int32_t surface_slot,
    double local_x,
    double local_y,
    double* out_local_z,
    double* out_global_z) {
    if (handle == nullptr || out_local_z == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或高程输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网尚未构建");
        }

        double local_z = 0.0;
        if (!slot_data->tin.QueryElevationAt(local_x, local_y, local_z, nullptr)) {
            return SetLastError(GEO_STATUS_TILE_NOT_FOUND, "查询坐标点位于三角网覆盖范围之外");
        }
        *out_local_z = local_z;
        if (out_global_z != nullptr) {
            *out_global_z = slot_data->rtc_transform.origin.z + local_z;
        }
        return SetLastError(GEO_STATUS_OK, "高程内插查询成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("高程查询异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("高程查询异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_dirty_tin_tiles(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t* out_tile_indices,
    uint32_t capacity,
    uint32_t* out_tile_count) {
    if (handle == nullptr || out_tile_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或脏瓦片数量指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            *out_tile_count = 0;
            return SetLastError(GEO_STATUS_OK, "目标槽位暂无活跃三角网瓦片");
        }

        const std::vector<uint32_t> dirty_tiles = slot_data->tin.GetDirtyTileIndices();
        *out_tile_count = static_cast<uint32_t>(dirty_tiles.size());
        if (out_tile_indices != nullptr && capacity > 0 && !dirty_tiles.empty()) {
            const uint32_t copy_n = (std::min)(capacity, *out_tile_count);
            std::memcpy(out_tile_indices, dirty_tiles.data(), static_cast<size_t>(copy_n) * sizeof(uint32_t));
        }
        return SetLastError(GEO_STATUS_OK, "获取三角网脏瓦片列表成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("获取脏瓦片列表异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("获取脏瓦片列表异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_fetch_tin_tile_gpu_packet(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t tile_index,
    bool clear_dirty_flag,
    uint8_t* out_buffer,
    size_t buffer_capacity,
    size_t* out_byte_size) {
    if (handle == nullptr || out_byte_size == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出字节长度指针为空", true, __func__);
    }
    try {
        const bool will_mutate_dirty = clear_dirty_flag && out_buffer != nullptr && buffer_capacity > 0;
        std::vector<uint8_t> packet;

        if (will_mutate_dirty) {
            std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
            SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
            if (slot_data == nullptr || !slot_data->tin.IsValid()) {
                return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网尚未构建");
            }
            const OperationResult res = slot_data->tin.SerializeTileToGpuPacket(
                tile_index, slot_data->rtc_transform, packet);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
            *out_byte_size = packet.size();
            if (buffer_capacity < packet.size()) {
                return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "接收缓冲区容量不足", true, __func__);
            }
            if (!packet.empty()) {
                std::memcpy(out_buffer, packet.data(), packet.size());
            }
            slot_data->tin.ClearTileDirty(tile_index);
            return SetLastError(GEO_STATUS_OK, "获取三角网 GPU 瓦片包并清除脏标记成功");
        } else {
            std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
            const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
            if (slot_data == nullptr || !slot_data->tin.IsValid()) {
                return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网尚未构建");
            }
            const OperationResult res = slot_data->tin.SerializeTileToGpuPacket(
                tile_index, slot_data->rtc_transform, packet);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
            *out_byte_size = packet.size();
            if (out_buffer == nullptr || buffer_capacity == 0) {
                return SetLastError(GEO_STATUS_OK, "已返回三角网瓦片数据包所需字节长度");
            }
            if (buffer_capacity < packet.size()) {
                return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "接收缓冲区容量不足", true, __func__);
            }
            if (!packet.empty()) {
                std::memcpy(out_buffer, packet.data(), packet.size());
            }
            return SetLastError(GEO_STATUS_OK, "获取三角网 GPU 瓦片包成功");
        }
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "序列化三角网瓦片失败：内存不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "序列化三角网瓦片失败：内存不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("获取三角网瓦片异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("获取三角网瓦片异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_select_tin_triangles_frustum(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double frustum_4_planes[4][4],
    bool crossing_mode,
    uint32_t max_results,
    uint32_t* out_triangle_ids,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || frustum_4_planes == nullptr || out_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄、视锥体选框平面数组或输出数量指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            *out_count = 0;
            return SetLastError(GEO_STATUS_OK, "目标槽位暂无有效三角网");
        }

        std::vector<uint32_t> matched;
        SelectTinTrianglesInFrustum(
            slot_data->tin, frustum_4_planes, crossing_mode, max_results, matched);

        *out_count = static_cast<uint32_t>(matched.size());
        if (out_triangle_ids != nullptr && capacity > 0 && !matched.empty()) {
            const uint32_t copy_n = (std::min)(capacity, *out_count);
            std::memcpy(out_triangle_ids, matched.data(), static_cast<size_t>(copy_n) * sizeof(uint32_t));
        }
        return SetLastError(GEO_STATUS_OK, "三角网视锥体框选查询完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("三角网框选查询异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("三角网框选查询异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_tin_triangles_xyz(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const uint32_t* triangle_ids,
    uint32_t triangle_count,
    double* out_xyz_flat,
    uint32_t xyz_double_capacity,
    uint32_t* out_valid_triangle_count) {
    if (handle == nullptr || out_valid_triangle_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出数量指针为空", true, __func__);
    }
    if (triangle_count == 0 || triangle_ids == nullptr) {
        *out_valid_triangle_count = 0;
        return SetLastError(GEO_STATUS_OK, "输入三角形编号列表为空");
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            *out_valid_triangle_count = 0;
            return SetLastError(GEO_STATUS_OK, "目标槽位暂无有效三角网");
        }

        std::vector<uint32_t> ids(triangle_ids, triangle_ids + triangle_count);
        std::vector<double> xyz_flat;
        const uint32_t valid_tris = ExtractTinTrianglesGeometry(slot_data->tin, ids, xyz_flat);

        if (out_xyz_flat == nullptr || xyz_double_capacity == 0) {
            *out_valid_triangle_count = valid_tris;
            return SetLastError(GEO_STATUS_OK, "已返回有效三角形数量");
        }

        const uint32_t max_tris_fit = xyz_double_capacity / 9u;
        const uint32_t copy_tris = (std::min)(valid_tris, max_tris_fit);
        if (copy_tris > 0) {
            std::memcpy(
                out_xyz_flat,
                xyz_flat.data(),
                static_cast<size_t>(copy_tris) * 9u * sizeof(double));
        }
        *out_valid_triangle_count = copy_tris;
        return SetLastError(GEO_STATUS_OK, "提取选中三角形局部三维几何成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("提取三角形坐标异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("提取三角形坐标异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_pick_tin_ray(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double ray_origin[3],
    const double ray_dir[3],
    GeoRayHitResult* out_hit) {
    if (handle == nullptr || ray_origin == nullptr || ray_dir == nullptr || out_hit == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：射线拾取输入或输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            out_hit->hit = false;
            out_hit->triangle_id = UINT32_MAX;
            out_hit->nearest_vertex_id = UINT32_MAX;
            out_hit->nearest_edge_slot = -1;
            out_hit->distance = 0.0;
            out_hit->hit_local_pos[0] = 0.0;
            out_hit->hit_local_pos[1] = 0.0;
            out_hit->hit_local_pos[2] = 0.0;
            return SetLastError(GEO_STATUS_OK, "目标槽位暂无可拾取三角网");
        }

        const Vec3d origin{ray_origin[0], ray_origin[1], ray_origin[2]};
        const Vec3d dir{ray_dir[0], ray_dir[1], ray_dir[2]};
        const RayHitResult hit = slot_data->tin.PickByRay(origin, dir);

        out_hit->hit = hit.hit;
        out_hit->triangle_id = hit.triangle_id;
        out_hit->nearest_vertex_id = hit.nearest_vertex_id;
        out_hit->nearest_edge_slot = hit.nearest_edge_slot;
        out_hit->distance = hit.hit ? hit.distance : 0.0;
        out_hit->hit_local_pos[0] = hit.hit_point.x;
        out_hit->hit_local_pos[1] = hit.hit_point.y;
        out_hit->hit_local_pos[2] = hit.hit_point.z;
        return SetLastError(GEO_STATUS_OK, "三维射线拾取完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("三维射线拾取异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("三维射线拾取异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_flip_edge(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t triangle_id,
    int32_t edge_slot,
    bool force_flip) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const OperationResult res = slot_data->editor->FlipEdge(triangle_id, edge_slot, force_flip);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("对角线翻转");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("边翻转操作异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("边翻转操作异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_modify_vertex_z(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t vertex_id,
    double new_local_z) {
    if (handle == nullptr || !std::isfinite(new_local_z)) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄为空或高程数值非有限实数", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const OperationResult res = slot_data->editor->ModifyVertexElevation(vertex_id, new_local_z);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("修改顶点高程");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("修改顶点高程异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("修改顶点高程异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_insert_vertex(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double local_xyz[3],
    uint16_t code_id,
    bool legalize_delaunay,
    uint32_t* out_vertex_id) {
    if (handle == nullptr || local_xyz == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或坐标指针为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const Vec3d pt{local_xyz[0], local_xyz[1], local_xyz[2]};
        const uint16_t flags = (code_id != 0)
            ? static_cast<uint16_t>(SurveyPoint::kFlagValid | SurveyPoint::kFlagFeature)
            : SurveyPoint::kFlagValid;
        const OperationResult res = slot_data->editor->InsertVertex(
            pt, 0, code_id, flags, legalize_delaunay, out_vertex_id);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("插入新顶点");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("插入顶点异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("插入顶点异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_insert_breakline(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double* xyz_array,
    uint32_t point_count,
    uint16_t code_id,
    bool interpolate_z_from_tin) {
    if (handle == nullptr || xyz_array == nullptr || point_count < 2) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：特征折线至少需要 2 个三维顶点", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const std::vector<Vec3d> polyline = UnpackVec3Array(xyz_array, point_count);
        const OperationResult res =
            slot_data->editor->InsertBreakline(polyline, code_id, interpolate_z_from_tin);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("嵌入强制特征线");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("嵌入特征线异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("嵌入特征线异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_delete_vertex(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t vertex_id) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const OperationResult res = slot_data->editor->DeleteVertex(vertex_id);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("删除顶点");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("删除顶点异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("删除顶点异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_delete_triangles(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const uint32_t* triangle_ids,
    uint32_t triangle_count,
    uint32_t* out_deleted_count) {
    if (handle == nullptr || out_deleted_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出删除计数指针为空", true, __func__);
    }
    if (triangle_ids == nullptr || triangle_count == 0) {
        *out_deleted_count = 0;
        return SetLastError(GEO_STATUS_OK, "未指定任何待删除三角形");
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            *out_deleted_count = 0;
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网为空，无法删除三角形", true, __func__);
        }

        TinMeshSnapshotData before_snap = CaptureTinMeshSnapshot(slot_data->tin);
        std::vector<uint32_t> id_list(triangle_ids, triangle_ids + triangle_count);

        uint32_t deleted_cnt = 0;
        const OperationResult res =
            DeleteTinTrianglesBatch(slot_data->tin, id_list, deleted_cnt);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        *out_deleted_count = deleted_cnt;
        if (deleted_cnt > 0) {
            TinMeshSnapshotData after_snap = CaptureTinMeshSnapshot(slot_data->tin);
            slot_data->RecordMeshSnapshotOp(
                "批量删除 " + std::to_string(deleted_cnt) + " 个三角形",
                std::move(before_snap),
                std::move(after_snap));
        }

        return SetLastError(GEO_STATUS_OK, "批量删除三角网三角形成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "批量删除三角形失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "批量删除三角形失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("批量删除三角形异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("批量删除三角形异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_clear(
    GeoProjectHandle handle,
    int32_t surface_slot) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            return SetLastError(GEO_STATUS_OK, "目标槽位三角网已为空");
        }

        TinMeshSnapshotData before_snap = CaptureTinMeshSnapshot(slot_data->tin);
        slot_data->tin.Clear();
        TinMeshSnapshotData after_snap;
        slot_data->RecordMeshSnapshotOp(
            "删除整幅三角网", std::move(before_snap), std::move(after_snap));

        GEO_LOG_INFO("[C_API] 已删除/清空槽位 %d 的整幅三角网（支持撤销恢复）", surface_slot);
        return SetLastError(GEO_STATUS_OK, "已删除指定槽位的整幅三角网");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("清空三角网异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("清空三角网异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_clip_polygon(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double* xyz_array,
    uint32_t point_count,
    bool keep_inside) {
    if (handle == nullptr || xyz_array == nullptr || point_count < 3) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：裁剪多边形至少需要 3 个顶点", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid() || !slot_data->editor) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位三角网未初始化", true, __func__);
        }
        const std::vector<Vec3d> polygon = UnpackVec3Array(xyz_array, point_count);
        const OperationResult res = slot_data->editor->ClipByPolygon(polygon, keep_inside);
        if (res.IsOk()) {
            slot_data->RecordEditorDeltaOp("多边形边界裁剪");
        }
        return SetLastErrorFromResult(res, __func__);
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("多边形裁剪异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("多边形裁剪异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_undo(GeoProjectHandle handle, int32_t surface_slot) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->CanUndo()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位没有可撤销的三角网编辑记录");
        }

        HybridHistoryEntry entry = std::move(slot_data->undo_timeline.back());
        slot_data->undo_timeline.pop_back();

        OperationResult res = OperationResult::Ok();
        if (entry.kind == HistoryEntryKind::kEditorDelta) {
            if (!slot_data->editor || !slot_data->editor->CanUndo()) {
                return SetLastError(GEO_STATUS_EMPTY_DATASET, "拓扑编辑器撤销栈为空");
            }
            res = slot_data->editor->Undo();
        } else {
            res = RestoreTinMeshSnapshot(entry.before_mesh, slot_data->tin);
        }

        if (!res.IsOk()) {
            slot_data->undo_timeline.push_back(std::move(entry));
            return SetLastErrorFromResult(res, __func__);
        }

        slot_data->redo_timeline.push_back(std::move(entry));
        return SetLastError(GEO_STATUS_OK, "三角网撤销操作成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("撤销操作异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("撤销操作异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_redo(GeoProjectHandle handle, int32_t surface_slot) {
    if (handle == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：工程句柄为空", true, __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        SurfaceSlotData* slot_data = handle->FindSlotMut(surface_slot);
        if (slot_data == nullptr || !slot_data->CanRedo()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "目标槽位没有可重做的三角网编辑记录");
        }

        HybridHistoryEntry entry = std::move(slot_data->redo_timeline.back());
        slot_data->redo_timeline.pop_back();

        OperationResult res = OperationResult::Ok();
        if (entry.kind == HistoryEntryKind::kEditorDelta) {
            if (!slot_data->editor || !slot_data->editor->CanRedo()) {
                return SetLastError(GEO_STATUS_EMPTY_DATASET, "拓扑编辑器重做栈为空");
            }
            res = slot_data->editor->Redo();
        } else {
            res = RestoreTinMeshSnapshot(entry.after_mesh, slot_data->tin);
        }

        if (!res.IsOk()) {
            slot_data->redo_timeline.push_back(std::move(entry));
            return SetLastErrorFromResult(res, __func__);
        }

        slot_data->undo_timeline.push_back(std::move(entry));
        return SetLastError(GEO_STATUS_OK, "三角网重做操作成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("重做操作异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("重做操作异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_tin_get_history_state(
    GeoProjectHandle handle,
    int32_t surface_slot,
    bool* out_can_undo,
    bool* out_can_redo) {
    if (handle == nullptr || out_can_undo == nullptr || out_can_redo == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：历史状态输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(surface_slot);
        if (slot_data == nullptr) {
            *out_can_undo = false;
            *out_can_redo = false;
            return SetLastError(GEO_STATUS_OK, "目标槽位暂无编辑历史");
        }
        *out_can_undo = slot_data->CanUndo();
        *out_can_redo = slot_data->CanRedo();
        return SetLastError(GEO_STATUS_OK, "查询编辑历史状态成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("查询历史状态异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("查询历史状态异常: ") + ex.what());
    }
}

// ==============================================================================
// 3. 四大土方算量引擎 C ABI 实现（三棱柱 / 快速微分 / 方格网 / 横断面 / 平衡标高）
// ==============================================================================

GEO_C_API GeoStatus geo_project_compute_earthwork_exact(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    uint32_t thread_count,
    GeoEarthworkSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或土方输出指针为空", true, __func__);
    }
    if (period1_slot == period2_slot) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "基准期与对比期不能选择同一期数槽位", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
        const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
        if (slot1 == nullptr || !slot1->tin.IsValid()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "选定的基准期尚未构建有效三角网", true, __func__);
        }
        if (slot2 == nullptr || !slot2->tin.IsValid()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "选定的对比期尚未构建有效三角网", true, __func__);
        }

        EarthworkOptions opts;
        opts.thread_count = thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        EarthworkCalculator calc;
        EarthworkReport report;
        const OperationResult res = calc.ComputeExactTinToTinVolume(
            slot1->tin, slot2->tin, opts, report);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        FillEarthworkSummary(report, *out_summary);
        return SetLastError(GEO_STATUS_OK, "精确三棱柱叠加土方算量完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("精确土方算量异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("精确土方算量异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_compute_earthwork_grid(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    double grid_step,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    uint32_t thread_count,
    GeoEarthworkSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或土方输出指针为空", true, __func__);
    }
    if (period1_slot == period2_slot) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "基准期与对比期不能选择同一期数槽位", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
        const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
        if (slot1 == nullptr || !slot1->tin.IsValid()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "选定的基准期尚未构建有效三角网", true, __func__);
        }
        if (slot2 == nullptr || !slot2->tin.IsValid()) {
            return SetLastError(GEO_STATUS_EMPTY_DATASET, "选定的对比期尚未构建有效三角网", true, __func__);
        }

        EarthworkOptions opts;
        opts.grid_step = (grid_step > 0.05) ? grid_step : 1.0;
        opts.thread_count = thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        EarthworkCalculator calc;
        EarthworkReport report;
        const OperationResult res = calc.ComputeFastGridDifferential(
            slot1->tin, slot2->tin, opts, report, nullptr);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        FillEarthworkSummary(report, *out_summary);
        return SetLastError(GEO_STATUS_OK, "并行网格微分土方估算完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("网格微分土方估算异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("网格微分土方估算异常: ") + ex.what());
    }
}

GEO_C_API GeoGridEarthworkParams geo_default_grid_earthwork_params(void) {
    GeoGridEarthworkParams p{};
    p.cell_size = 10.0;
    p.rotation_deg = 0.0;
    p.use_custom_origin = false;
    p.origin_local_x = 0.0;
    p.origin_local_y = 0.0;
    p.use_uniform_design_elevation = false;
    p.design_elevation_local_z = 0.0;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_compute_earthwork_grid_cells(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoGridEarthworkParams* params,
    GeoGridEarthworkSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或方格网摘要输出指针为空", true, __func__);
    }
    try {
        const GeoGridEarthworkParams eff =
            (params != nullptr) ? *params : geo_default_grid_earthwork_params();

        if (!eff.use_uniform_design_elevation && period1_slot == period2_slot) {
            return SetLastError(
                GEO_STATUS_INVALID_ARGUMENT,
                "两期方格网对比模式下，基准期与对比期不能选择同一期数槽位",
                true,
                __func__);
        }

        GridEarthworkOptions opts;
        opts.cell_size = eff.cell_size;
        opts.rotation_deg = eff.rotation_deg;
        opts.use_custom_origin = eff.use_custom_origin;
        opts.origin_local_x = eff.origin_local_x;
        opts.origin_local_y = eff.origin_local_y;
        opts.use_uniform_design_elevation = eff.use_uniform_design_elevation;
        opts.design_elevation_local_z = eff.design_elevation_local_z;
        opts.thread_count = eff.thread_count;
        opts.export_cell_details = true;
        opts.export_zero_contours = true;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        GridEarthworkReport report;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
            if (slot1 == nullptr || !slot1->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "选定的基准原地面期数尚未构建有效三角网", true, __func__);
            }
            const TiledTinSurface* tin2_ptr = nullptr;
            if (!eff.use_uniform_design_elevation) {
                const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
                if (slot2 == nullptr || !slot2->tin.IsValid()) {
                    return SetLastError(
                        GEO_STATUS_EMPTY_DATASET, "选定的目标对比期尚未构建有效三角网", true, __func__);
                }
                tin2_ptr = &slot2->tin;
            }

            GridEarthworkCalculator calc;
            const OperationResult res = calc.Compute(slot1->tin, tin2_ptr, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->cut_volume_m3 = report.cut_volume_m3;
        out_summary->fill_volume_m3 = report.fill_volume_m3;
        out_summary->net_volume_m3 = report.net_volume_m3;
        out_summary->total_area_m2 = report.total_area_m2;
        out_summary->cut_area_m2 = report.cut_area_m2;
        out_summary->fill_area_m2 = report.fill_area_m2;
        out_summary->zero_area_m2 = report.zero_area_m2;
        out_summary->max_cut_depth_m = report.max_cut_depth_m;
        out_summary->max_fill_height_m = report.max_fill_height_m;
        out_summary->cell_size = report.cell_size;
        out_summary->rotation_deg = report.rotation_deg;
        out_summary->origin_local_x = report.origin_local_x;
        out_summary->origin_local_y = report.origin_local_y;
        out_summary->grid_cols = report.grid_cols;
        out_summary->grid_rows = report.grid_rows;
        out_summary->valid_cell_count = report.valid_cell_count;
        out_summary->full_cell_count = report.full_cell_count;
        out_summary->partial_cell_count = report.partial_cell_count;
        out_summary->zero_contour_segment_count = static_cast<uint32_t>(report.zero_contours.size());
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_grid_earthwork_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "方格网法土方算量完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "方格网法算量失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "方格网法算量失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("方格网法算量异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("方格网法算量异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_cells(
    GeoProjectHandle handle,
    GeoGridCellDetail* out_cells,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出计数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& cells = handle->last_grid_earthwork_report.cells;
        const uint32_t total = static_cast<uint32_t>(cells.size());
        *out_count = total;

        if (out_cells == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回方格网明细总数");
        }

        const uint32_t copy_n = (std::min)(capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const GridCellDetail& src = cells[i];
            GeoGridCellDetail& dst = out_cells[i];
            dst.col = src.col;
            dst.row = src.row;
            dst.center_local_x = src.center_local_x;
            dst.center_local_y = src.center_local_y;
            for (int k = 0; k < 4; ++k) {
                dst.corner_x[k] = src.corner_x[k];
                dst.corner_y[k] = src.corner_y[k];
                dst.orig_z[k] = src.orig_z[k];
                dst.design_z[k] = src.design_z[k];
                dst.delta_z[k] = src.delta_z[k];
            }
            dst.valid_corner_mask = src.valid_corner_mask;
            dst.is_partial_cell = src.is_partial_cell;
            dst.cut_volume_m3 = src.cut_volume_m3;
            dst.fill_volume_m3 = src.fill_volume_m3;
            dst.cut_area_m2 = src.cut_area_m2;
            dst.fill_area_m2 = src.fill_area_m2;
        }
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取方格网逐格明细成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取方格网明细异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取方格网明细异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_zero_contours(
    GeoProjectHandle handle,
    double* out_xyz6_flat,
    uint32_t segment_capacity,
    uint32_t* out_segment_count) {
    if (handle == nullptr || out_segment_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出线段数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& segs = handle->last_grid_earthwork_report.zero_contours;
        const uint32_t total = static_cast<uint32_t>(segs.size());
        *out_segment_count = total;

        if (out_xyz6_flat == nullptr || segment_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回零填挖分界线段总数");
        }

        const uint32_t copy_n = (std::min)(segment_capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const ZeroContourSegment& s = segs[i];
            const size_t base = static_cast<size_t>(i) * 6u;
            out_xyz6_flat[base + 0] = s.start_pt.x;
            out_xyz6_flat[base + 1] = s.start_pt.y;
            out_xyz6_flat[base + 2] = s.start_pt.z;
            out_xyz6_flat[base + 3] = s.end_pt.x;
            out_xyz6_flat[base + 4] = s.end_pt.y;
            out_xyz6_flat[base + 5] = s.end_pt.z;
        }
        *out_segment_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取零填挖分界线成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取零填挖分界线异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取零填挖分界线异常: ") + ex.what());
    }
}

GEO_C_API GeoSectionEarthworkParams geo_default_section_earthwork_params(void) {
    GeoSectionEarthworkParams p{};
    p.start_mileage = 0.0;
    p.station_interval = 20.0;
    p.include_alignment_vertices = true;
    p.left_width = 30.0;
    p.right_width = 30.0;
    p.sample_step = 1.0;
    p.use_uniform_design_elevation = false;
    p.design_elevation_local_z = 0.0;
    p.volume_method = static_cast<int32_t>(SectionVolumeMethod::kAverageEndArea);
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_compute_earthwork_sections(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* alignment_xyz_array,
    uint32_t alignment_point_count,
    const GeoSectionEarthworkParams* params,
    GeoSectionEarthworkSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或断面摘要输出指针为空", true, __func__);
    }
    if (alignment_xyz_array == nullptr || alignment_point_count < 2) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "横断面中心线至少需要 2 个三维顶点", true, __func__);
    }
    try {
        const GeoSectionEarthworkParams eff =
            (params != nullptr) ? *params : geo_default_section_earthwork_params();

        if (!eff.use_uniform_design_elevation && period1_slot == period2_slot) {
            return SetLastError(
                GEO_STATUS_INVALID_ARGUMENT,
                "两期横断面对比模式下，基准期与对比期不能选择同一期数槽位",
                true,
                __func__);
        }

        SectionEarthworkOptions opts;
        opts.alignment_polyline = UnpackVec3Array(alignment_xyz_array, alignment_point_count);
        opts.start_mileage = eff.start_mileage;
        opts.station_interval = eff.station_interval;
        opts.include_alignment_vertices = eff.include_alignment_vertices;
        opts.left_width = eff.left_width;
        opts.right_width = eff.right_width;
        opts.sample_step = eff.sample_step;
        opts.use_uniform_design_elevation = eff.use_uniform_design_elevation;
        opts.design_elevation_local_z = eff.design_elevation_local_z;
        opts.volume_method = (eff.volume_method == 1)
                                 ? SectionVolumeMethod::kPrismoidal
                                 : SectionVolumeMethod::kAverageEndArea;
        opts.export_profile_lines = true;
        opts.thread_count = eff.thread_count;

        SectionEarthworkReport report;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
            if (slot1 == nullptr || !slot1->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "选定的基准原地面期数尚未构建有效三角网", true, __func__);
            }
            const TiledTinSurface* tin2_ptr = nullptr;
            if (!eff.use_uniform_design_elevation) {
                const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
                if (slot2 == nullptr || !slot2->tin.IsValid()) {
                    return SetLastError(
                        GEO_STATUS_EMPTY_DATASET, "选定的对比期尚未构建有效三角网", true, __func__);
                }
                tin2_ptr = &slot2->tin;
            }

            SectionEarthworkCalculator calc;
            const OperationResult res = calc.Compute(slot1->tin, tin2_ptr, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->cut_volume_m3 = report.cut_volume_m3;
        out_summary->fill_volume_m3 = report.fill_volume_m3;
        out_summary->net_volume_m3 = report.net_volume_m3;
        out_summary->total_alignment_length_m = report.total_alignment_length_m;
        out_summary->station_count = report.station_count;
        out_summary->volume_method = static_cast<int32_t>(report.volume_method);
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_section_earthwork_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "横断面法土方算量完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "横断面法算量失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "横断面法算量失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("横断面法算量异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("横断面法算量异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_section_stations(
    GeoProjectHandle handle,
    GeoSectionStationSummary* out_stations,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出桩号计数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& stations = handle->last_section_earthwork_report.stations;
        const uint32_t total = static_cast<uint32_t>(stations.size());
        *out_count = total;

        if (out_stations == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回横断面桩号总数");
        }

        const uint32_t copy_n = (std::min)(capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const SectionStationDetail& src = stations[i];
            GeoSectionStationSummary& dst = out_stations[i];
            dst.station_index = src.station_index;
            dst.mileage_m = src.mileage_m;
            dst.center_local_pos[0] = src.center_pos.x;
            dst.center_local_pos[1] = src.center_pos.y;
            dst.center_local_pos[2] = src.center_pos.z;
            dst.dir_right_x = src.dir_right_x;
            dst.dir_right_y = src.dir_right_y;
            dst.center_orig_z = src.center_orig_z;
            dst.center_design_z = src.center_design_z;
            dst.center_valid = src.center_valid;
            dst.cut_area_m2 = src.cut_area_m2;
            dst.fill_area_m2 = src.fill_area_m2;
            dst.segment_cut_volume_m3 = src.segment_cut_volume_m3;
            dst.segment_fill_volume_m3 = src.segment_fill_volume_m3;
            dst.valid_width_m = src.valid_width_m;
            dst.profile_point_count = static_cast<uint32_t>(src.orig_profile_3d.size());
        }
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取横断面逐桩号明细成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取横断面桩号明细异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取横断面桩号明细异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_section_profile_xyz(
    GeoProjectHandle handle,
    uint32_t station_index,
    double* out_orig_xyz_flat,
    double* out_design_xyz_flat,
    uint32_t point_capacity,
    uint32_t* out_point_count) {
    if (handle == nullptr || out_point_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或点数输出指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& stations = handle->last_section_earthwork_report.stations;
        if (station_index >= stations.size()) {
            *out_point_count = 0;
            return SetLastError(GEO_STATUS_TILE_NOT_FOUND, "请求的横断面桩号索引超出范围");
        }

        const SectionStationDetail& st = stations[station_index];
        const uint32_t total = static_cast<uint32_t>(
            (std::min)(st.orig_profile_3d.size(), st.design_profile_3d.size()));
        *out_point_count = total;

        if ((out_orig_xyz_flat == nullptr && out_design_xyz_flat == nullptr) ||
            point_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回指定桩号三维断面采样点数");
        }

        const uint32_t copy_n = (std::min)(point_capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const size_t base = static_cast<size_t>(i) * 3u;
            if (out_orig_xyz_flat != nullptr) {
                out_orig_xyz_flat[base + 0] = st.orig_profile_3d[i].x;
                out_orig_xyz_flat[base + 1] = st.orig_profile_3d[i].y;
                out_orig_xyz_flat[base + 2] = st.orig_profile_3d[i].z;
            }
            if (out_design_xyz_flat != nullptr) {
                out_design_xyz_flat[base + 0] = st.design_profile_3d[i].x;
                out_design_xyz_flat[base + 1] = st.design_profile_3d[i].y;
                out_design_xyz_flat[base + 2] = st.design_profile_3d[i].z;
            }
        }
        *out_point_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取指定桩号三维断面折线成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取三维断面折线异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取三维断面折线异常: ") + ex.what());
    }
}

GEO_C_API GeoBalanceElevationParams geo_default_balance_elevation_params(void) {
    GeoBalanceElevationParams p{};
    p.cut_to_fill_ratio = 1.0;
    p.target_net_volume_m3 = 0.0;
    p.elevation_tolerance_m = 1e-4;
    p.max_iterations = 64;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_solve_balance_elevation(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoBalanceElevationParams* params,
    GeoBalanceElevationSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或平衡标高输出指针为空", true, __func__);
    }
    try {
        const GeoBalanceElevationParams eff =
            (params != nullptr) ? *params : geo_default_balance_elevation_params();

        BalanceElevationOptions opts;
        opts.cut_to_fill_ratio = eff.cut_to_fill_ratio;
        opts.target_net_volume_m3 = eff.target_net_volume_m3;
        opts.elevation_tolerance_m = eff.elevation_tolerance_m;
        opts.max_iterations = eff.max_iterations;
        opts.thread_count = eff.thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
        const SurfaceSlotData* slot_data = handle->FindSlot(terrain_slot);
        if (slot_data == nullptr || !slot_data->tin.IsValid()) {
            return SetLastError(
                GEO_STATUS_EMPTY_DATASET, "选定的原地面期数尚未构建有效三角网", true, __func__);
        }

        BalanceElevationSolver solver;
        BalanceElevationReport report;
        const OperationResult res = solver.Solve(slot_data->tin, opts, report);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        const double rtc_z = slot_data->rtc_transform.origin.z;
        out_summary->balanced_local_z = report.balanced_local_z;
        out_summary->balanced_global_z = rtc_z + report.balanced_local_z;
        out_summary->cut_volume_m3 = report.cut_volume_m3;
        out_summary->fill_volume_m3 = report.fill_volume_m3;
        out_summary->effective_fill_from_cut_m3 = report.effective_fill_from_cut_m3;
        out_summary->residual_volume_m3 = report.residual_volume_m3;
        out_summary->total_area_m2 = report.total_area_m2;
        out_summary->cut_area_m2 = report.cut_area_m2;
        out_summary->fill_area_m2 = report.fill_area_m2;
        out_summary->zero_area_m2 = report.zero_area_m2;
        out_summary->min_terrain_global_z = rtc_z + report.min_terrain_local_z;
        out_summary->max_terrain_global_z = rtc_z + report.max_terrain_local_z;
        out_summary->mean_terrain_global_z = rtc_z + report.mean_terrain_local_z;
        out_summary->iterations = report.iterations;
        out_summary->converged = report.converged;
        out_summary->elapsed_seconds = report.elapsed_seconds;

        return SetLastError(GEO_STATUS_OK, "土方零填挖平衡标高自动试算完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "平衡标高试算失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "平衡标高试算失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("平衡标高试算异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("平衡标高试算异常: ") + ex.what());
    }
}

// ==============================================================================
// 4. 多级放坡建模与土方算量接口实现
// ==============================================================================

GEO_C_API GeoGradingParams geo_default_grading_params(void) {
    GeoGradingParams p{};
    p.direction = static_cast<int32_t>(GradingDirection::kOutward);
    p.vertical_mode = static_cast<int32_t>(GradingVerticalMode::kAutoCutFill);
    p.use_uniform_base_elevation = false;
    p.base_elevation = 0.0;
    p.auto_daylight_to_terrain = true;
    p.extend_last_stage_to_terrain = true;
    p.max_extension_height = 500.0;
    p.cap_inward_bottom = true;
    p.perimeter_sample_step = 1.5;
    p.output_tile_size = 128.0;
    return p;
}

GEO_C_API GeoStatus geo_project_compute_slope_grading(
    GeoProjectHandle handle,
    int32_t original_terrain_slot,
    const double* base_xyz_array,
    uint32_t base_point_count,
    const GeoSlopeStageSpec* stages,
    uint32_t stage_count,
    const GeoGradingParams* params,
    bool generate_merged_terrain,
    double* out_daylight_xyz,
    uint32_t daylight_xyz_capacity,
    GeoGradingSummary* out_summary) {
    if (handle == nullptr || base_xyz_array == nullptr || base_point_count < 3 ||
        stages == nullptr || stage_count == 0 || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "放坡参数非法：请提供至少 3 个轮廓顶点与至少 1 级边坡参数",
            true,
            __func__);
    }
    try {
        std::unique_lock<std::shared_mutex> lock(handle->rw_mutex);
        const SurfaceSlotData* orig_slot = handle->FindSlot(original_terrain_slot);
        if (orig_slot == nullptr || !orig_slot->tin.IsValid()) {
            return SetLastError(
                GEO_STATUS_EMPTY_DATASET,
                "指定的放坡基准原地面期数尚未构建有效三角网",
                true,
                __func__);
        }

        const GeoGradingParams effective = (params != nullptr) ? *params : geo_default_grading_params();
        MultiStageGradingOptions opts;
        opts.direction = (effective.direction == 1)
            ? GradingDirection::kInward
            : GradingDirection::kOutward;
        if (effective.vertical_mode < 0) {
            opts.vertical_mode = GradingVerticalMode::kSlopeDown;
        } else if (effective.vertical_mode > 0) {
            opts.vertical_mode = GradingVerticalMode::kSlopeUp;
        } else {
            opts.vertical_mode = GradingVerticalMode::kAutoCutFill;
        }
        opts.base_polygon = UnpackVec3Array(base_xyz_array, base_point_count);
        opts.use_uniform_base_elevation = effective.use_uniform_base_elevation;
        opts.base_elevation = effective.base_elevation;
        opts.auto_daylight_to_terrain = effective.auto_daylight_to_terrain;
        opts.extend_last_stage_to_terrain = effective.extend_last_stage_to_terrain;
        opts.max_extension_height =
            (std::isfinite(effective.max_extension_height) && effective.max_extension_height > 1.0)
                ? effective.max_extension_height
                : 500.0;
        opts.cap_inward_bottom = effective.cap_inward_bottom;
        opts.perimeter_sample_step = (effective.perimeter_sample_step > 0.1)
            ? effective.perimeter_sample_step
            : 1.5;
        opts.output_tile_size = (effective.output_tile_size > 1.0)
            ? effective.output_tile_size
            : 128.0;

        opts.stages.reserve(stage_count);
        for (uint32_t i = 0; i < stage_count; ++i) {
            SlopeStageSpec st;
            st.stage_height = stages[i].stage_height;
            st.slope_ratio = stages[i].slope_ratio;
            st.berm_width = stages[i].berm_width;
            st.berm_slope_ratio = stages[i].berm_slope_ratio;
            opts.stages.push_back(st);
        }

        TiledTinSurface new_design_tin;
        TiledTinSurface new_merged_tin;
        MultiStageGradingResult grading_res;

        SlopeGradingEngine engine;
        const OperationResult op_res = engine.GenerateMultiStageGrading(
            orig_slot->tin,
            opts,
            new_design_tin,
            generate_merged_terrain ? &new_merged_tin : nullptr,
            grading_res);
        if (!op_res.IsOk()) {
            return SetLastErrorFromResult(op_res, __func__);
        }

        SurfaceSlotData& design_slot = handle->GetOrCreateSlot(GEO_SURFACE_GRADING_DESIGN_ONLY);
        design_slot.rtc_transform = handle->master_rtc;
        design_slot.tin = std::move(new_design_tin);
        design_slot.ClearAllHistory();

        if (generate_merged_terrain && new_merged_tin.IsValid()) {
            SurfaceSlotData& merged_slot = handle->GetOrCreateSlot(GEO_SURFACE_GRADING_MERGED_TERRAIN);
            merged_slot.rtc_transform = handle->master_rtc;
            merged_slot.tin = std::move(new_merged_tin);
            merged_slot.ClearAllHistory();
        }

        const uint32_t dl_count = static_cast<uint32_t>(grading_res.daylight_polyline.size());
        if (out_daylight_xyz != nullptr && daylight_xyz_capacity > 0 && dl_count > 0) {
            const uint32_t copy_n = (std::min)(dl_count, daylight_xyz_capacity);
            for (uint32_t i = 0; i < copy_n; ++i) {
                const size_t base = static_cast<size_t>(i) * 3u;
                out_daylight_xyz[base] = grading_res.daylight_polyline[i].x;
                out_daylight_xyz[base + 1] = grading_res.daylight_polyline[i].y;
                out_daylight_xyz[base + 2] = grading_res.daylight_polyline[i].z;
            }
        }

        FillEarthworkSummary(grading_res.earthwork, out_summary->earthwork);
        out_summary->daylight_perimeter_m = grading_res.daylight_perimeter_m;
        out_summary->slope_surface_area_m2 = grading_res.slope_surface_area_m2;
        out_summary->berm_surface_area_m2 = grading_res.berm_surface_area_m2;
        out_summary->base_pad_area_m2 = grading_res.base_pad_area_m2;
        out_summary->actual_stages_used = grading_res.actual_stages_used;
        out_summary->daylight_vertex_count = dl_count;
        out_summary->daylight_converged = grading_res.daylight_converged;
        out_summary->elapsed_seconds = grading_res.elapsed_seconds;

        return SetLastError(GEO_STATUS_OK, "多级放坡建模与土方计算完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "多级放坡建模失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "多级放坡建模失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("多级放坡建模异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("多级放坡建模异常: ") + ex.what());
    }
}

// ==============================================================================
// 5. 第三阶段核验分析与行业交付闭环 C ABI 实现（实时剖面 / 3D 热力图 / 分层 DXF）
// ==============================================================================

GEO_C_API GeoProfileSampleParams geo_default_profile_sample_params(void) {
    GeoProfileSampleParams p{};
    p.sample_step_m = 0.5;
    p.include_polyline_vertices = true;
    p.max_samples = 4096;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_sample_multi_period_profile(
    GeoProjectHandle handle,
    const int32_t* slot_ids,
    uint32_t slot_count,
    const double* polyline_xyz_array,
    uint32_t polyline_point_count,
    const GeoProfileSampleParams* params,
    GeoProfileSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄或剖面汇总输出指针为空",
            true,
            __func__);
    }
    if (slot_ids == nullptr || slot_count == 0) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：至少需要指定 1 个参与剖面对比的曲面槽位",
            true,
            __func__);
    }
    if (polyline_xyz_array == nullptr || polyline_point_count < 2) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：剖面切线至少需要 2 个坐标顶点",
            true,
            __func__);
    }

    try {
        const GeoProfileSampleParams eff =
            (params != nullptr) ? *params : geo_default_profile_sample_params();

        ProfileSampleOptions opts;
        opts.polyline = UnpackVec3Array(polyline_xyz_array, polyline_point_count);
        opts.sample_step_m = eff.sample_step_m;
        opts.include_polyline_vertices = eff.include_polyline_vertices;
        opts.max_samples = eff.max_samples;
        opts.thread_count = eff.thread_count;

        MultiPeriodProfileReport report;
        {
            // 在共享读锁下并发采样任意多期三角网，完全不阻塞三维视口渲染与交互
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            std::vector<ProfileSurfaceInput> inputs;
            inputs.reserve(slot_count);

            for (uint32_t i = 0; i < slot_count; ++i) {
                const int32_t sid = slot_ids[i];
                const SurfaceSlotData* sd = handle->FindSlot(sid);
                if (sd != nullptr && sd->tin.IsValid()) {
                    ProfileSurfaceInput item{};
                    item.slot_id = sid;
                    item.surface = &sd->tin;
                    item.rtc_origin_z = sd->rtc_transform.initialized
                                            ? sd->rtc_transform.origin.z
                                            : handle->master_rtc.origin.z;
                    inputs.push_back(item);
                }
            }

            if (inputs.empty()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET,
                    "指定的期数槽位均尚未构建有效三角网，无法采样高程剖面",
                    true,
                    __func__);
            }

            ProfileComparisonSampler sampler;
            const OperationResult res = sampler.Sample(inputs, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->total_length_m = report.total_length_m;
        out_summary->effective_sample_step_m = report.effective_sample_step_m;
        out_summary->sample_count = report.sample_count;
        out_summary->series_count = static_cast<uint32_t>(report.series.size());
        out_summary->has_pair_comparison = report.has_pair_comparison;
        out_summary->pair_cut_area_m2 = report.pair_cut_area_m2;
        out_summary->pair_fill_area_m2 = report.pair_fill_area_m2;
        out_summary->pair_max_cut_depth_m = report.pair_max_cut_depth_m;
        out_summary->pair_max_fill_height_m = report.pair_max_fill_height_m;
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_profile_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "多期实时高程剖面对比采样完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "多期剖面采样失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "多期剖面采样失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("多期剖面采样异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("多期剖面采样异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_profile_geometry(
    GeoProjectHandle handle,
    double* out_distances_m,
    double* out_plan_xyz3,
    uint32_t sample_capacity,
    uint32_t* out_sample_count) {
    if (handle == nullptr || out_sample_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或采样点数输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& rep = handle->last_profile_report;
        const uint32_t total = static_cast<uint32_t>(
            (std::min)(rep.distances_m.size(), rep.plan_points.size()));
        *out_sample_count = total;

        if ((out_distances_m == nullptr && out_plan_xyz3 == nullptr) ||
            sample_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回最近一次剖面采样总点数");
        }

        const uint32_t copy_n = (std::min)(sample_capacity, total);
        if (out_distances_m != nullptr) {
            std::memcpy(
                out_distances_m,
                rep.distances_m.data(),
                static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_plan_xyz3 != nullptr) {
            for (uint32_t i = 0; i < copy_n; ++i) {
                const size_t base = static_cast<size_t>(i) * 3u;
                out_plan_xyz3[base + 0] = rep.plan_points[i].x;
                out_plan_xyz3[base + 1] = rep.plan_points[i].y;
                out_plan_xyz3[base + 2] = rep.plan_points[i].z;
            }
        }
        *out_sample_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取多期剖面轨迹与里程成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取剖面轨迹异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取剖面轨迹异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_profile_series(
    GeoProjectHandle handle,
    uint32_t series_index,
    GeoProfileSeriesMeta* out_meta,
    double* out_local_z,
    double* out_global_z,
    uint8_t* out_valid_mask,
    uint32_t sample_capacity,
    uint32_t* out_sample_count) {
    if (handle == nullptr || out_sample_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或点数输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& all_series = handle->last_profile_report.series;
        if (series_index >= all_series.size()) {
            *out_sample_count = 0;
            return SetLastError(GEO_STATUS_TILE_NOT_FOUND, "请求的剖面期数索引超出范围");
        }

        const ProfileSeriesData& sd = all_series[series_index];
        if (out_meta != nullptr) {
            out_meta->slot_id = sd.slot_id;
            out_meta->valid_count = sd.valid_count;
            out_meta->min_global_z = sd.min_global_z;
            out_meta->max_global_z = sd.max_global_z;
        }

        const uint32_t total = static_cast<uint32_t>(
            (std::min)({sd.local_z.size(), sd.global_z.size(), sd.valid_mask.size()}));
        *out_sample_count = total;

        const bool no_arrays =
            (out_local_z == nullptr && out_global_z == nullptr && out_valid_mask == nullptr);
        if (no_arrays || sample_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回单期剖面元数据与采样点数");
        }

        const uint32_t copy_n = (std::min)(sample_capacity, total);
        if (out_local_z != nullptr) {
            std::memcpy(out_local_z, sd.local_z.data(), static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_global_z != nullptr) {
            std::memcpy(out_global_z, sd.global_z.data(), static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_valid_mask != nullptr) {
            std::memcpy(
                out_valid_mask, sd.valid_mask.data(), static_cast<size_t>(copy_n) * sizeof(uint8_t));
        }
        *out_sample_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取单期剖面高程序列成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取单期剖面序列异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取单期剖面序列异常: ") + ex.what());
    }
}

GEO_C_API GeoHeatmapParams geo_default_heatmap_params(void) {
    GeoHeatmapParams p{};
    p.grid_step_m = 0.0;
    p.max_grid_cells = 90000;
    p.zero_band_threshold_m = 0.05;
    p.z_lift_m = 0.08;
    p.use_uniform_design_elevation = false;
    p.design_elevation_local_z = 0.0;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_generate_cutfill_heatmap(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoHeatmapParams* params,
    GeoHeatmapSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或热力图摘要输出指针为空",
            true,
            __func__);
    }
    try {
        const GeoHeatmapParams eff = (params != nullptr) ? *params : geo_default_heatmap_params();
        if (!eff.use_uniform_design_elevation && period1_slot == period2_slot) {
            return SetLastError(
                GEO_STATUS_INVALID_ARGUMENT,
                "两期填挖高差热力图模式下，基准期与对比期不能选择同一槽位",
                true,
                __func__);
        }

        CutFillHeatmapOptions opts;
        opts.grid_step_m = eff.grid_step_m;
        opts.max_grid_cells = eff.max_grid_cells;
        opts.zero_band_threshold_m = eff.zero_band_threshold_m;
        opts.z_lift_m = eff.z_lift_m;
        opts.use_uniform_design_elevation = eff.use_uniform_design_elevation;
        opts.design_elevation_local_z = eff.design_elevation_local_z;
        opts.thread_count = eff.thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        CutFillHeatmapMesh mesh;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
            if (slot1 == nullptr || !slot1->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET,
                    "选定的基准原地面期数尚未构建有效三角网",
                    true,
                    __func__);
            }
            const TiledTinSurface* tin2_ptr = nullptr;
            if (!eff.use_uniform_design_elevation) {
                const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
                if (slot2 == nullptr || !slot2->tin.IsValid()) {
                    return SetLastError(
                        GEO_STATUS_EMPTY_DATASET,
                        "选定的对比期目标面尚未构建有效三角网",
                        true,
                        __func__);
                }
                tin2_ptr = &slot2->tin;
            }

            CutFillHeatmapGenerator gen;
            const OperationResult res = gen.Generate(slot1->tin, tin2_ptr, opts, mesh);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->vertex_count = mesh.vertex_count;
        out_summary->triangle_count = mesh.triangle_count;
        out_summary->grid_cols = mesh.grid_cols;
        out_summary->grid_rows = mesh.grid_rows;
        out_summary->effective_grid_step_m = mesh.effective_grid_step_m;
        out_summary->min_delta_z_m = mesh.min_delta_z_m;
        out_summary->max_delta_z_m = mesh.max_delta_z_m;
        out_summary->p05_delta_z_m = mesh.p05_delta_z_m;
        out_summary->p95_delta_z_m = mesh.p95_delta_z_m;
        out_summary->mean_delta_z_m = mesh.mean_delta_z_m;
        out_summary->cut_area_m2 = mesh.cut_area_m2;
        out_summary->fill_area_m2 = mesh.fill_area_m2;
        out_summary->zero_area_m2 = mesh.zero_area_m2;
        out_summary->elapsed_seconds = mesh.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_heatmap_mesh = std::move(mesh);
        }

        return SetLastError(GEO_STATUS_OK, "填挖高差 3D 热力网格生成完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "生成 3D 填挖热力图失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "生成 3D 填挖热力图失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("生成 3D 填挖热力图异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("生成 3D 填挖热力图异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_heatmap_buffers(
    GeoProjectHandle handle,
    float* out_positions_xyz3,
    float* out_delta_z,
    uint32_t vertex_capacity,
    uint32_t* out_vertex_count,
    uint32_t* out_indices,
    uint32_t index_capacity,
    uint32_t* out_index_count) {
    if (handle == nullptr || out_vertex_count == nullptr || out_index_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或热力图缓冲长度输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& mesh = handle->last_heatmap_mesh;
        const uint32_t v_total = static_cast<uint32_t>(mesh.delta_z.size());
        const uint32_t i_total = static_cast<uint32_t>(mesh.indices.size());

        *out_vertex_count = v_total;
        *out_index_count = i_total;

        if ((out_positions_xyz3 != nullptr || out_delta_z != nullptr) &&
            vertex_capacity > 0 && v_total > 0) {
            const uint32_t copy_v = (std::min)(vertex_capacity, v_total);
            if (out_positions_xyz3 != nullptr) {
                std::memcpy(
                    out_positions_xyz3,
                    mesh.positions_xyz.data(),
                    static_cast<size_t>(copy_v) * 3u * sizeof(float));
            }
            if (out_delta_z != nullptr) {
                std::memcpy(
                    out_delta_z,
                    mesh.delta_z.data(),
                    static_cast<size_t>(copy_v) * sizeof(float));
            }
            *out_vertex_count = copy_v;
        }

        if (out_indices != nullptr && index_capacity > 0 && i_total > 0) {
            const uint32_t copy_i = (std::min)(index_capacity, i_total);
            std::memcpy(
                out_indices,
                mesh.indices.data(),
                static_cast<size_t>(copy_i) * sizeof(uint32_t));
            *out_index_count = copy_i;
        }

        return SetLastError(GEO_STATUS_OK, "读取 3D 热力网格缓冲成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取热力图缓冲异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取热力图缓冲异常: ") + ex.what());
    }
}

GEO_C_API GeoDxfExportParams geo_default_dxf_export_params(void) {
    GeoDxfExportParams p{};
    p.export_tin_3dface = true;
    p.export_contours = true;
    p.contour_interval_m = 1.0;
    p.contour_major_every = 5;
    p.export_grid_earthwork = true;
    p.export_grid_annotations = true;
    p.export_section_earthwork = true;
    p.export_grading_surface = true;
    p.export_cad_vectors = true;
    p.text_height_m = 0.0;
    return p;
}

GEO_C_API GeoStatus geo_project_export_dxf(
    GeoProjectHandle handle,
    const char* utf8_file_path,
    int32_t base_tin_slot,
    const GeoDxfExportParams* params,
    const GeoDxfCadEntityDesc* cad_entities,
    uint32_t cad_entity_count,
    const double* cad_points_xyz3,
    uint32_t total_cad_points,
    GeoDxfExportSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0') {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄或 DXF 导出文件路径为空",
            true,
            __func__);
    }
    try {
        const GeoDxfExportParams eff =
            (params != nullptr) ? *params : geo_default_dxf_export_params();

        DxfExportOptions opts;
        opts.export_tin_3dface = eff.export_tin_3dface;
        opts.export_contours = eff.export_contours;
        opts.contour_interval_m = eff.contour_interval_m;
        opts.contour_major_every = eff.contour_major_every;
        opts.export_grid_earthwork = eff.export_grid_earthwork;
        opts.export_grid_annotations = eff.export_grid_annotations;
        opts.export_section_earthwork = eff.export_section_earthwork;
        opts.export_grading_surface = eff.export_grading_surface;
        opts.export_cad_vectors = eff.export_cad_vectors;
        opts.text_height_m = eff.text_height_m;

        // 解包扁平化的用户 CAD 矢量描述表（带无符号防溢出安全越界检查）
        std::vector<DxfCadEntityInput> unpacked_cad;
        if (cad_entities != nullptr && cad_entity_count > 0 &&
            cad_points_xyz3 != nullptr && total_cad_points > 0) {
            unpacked_cad.reserve(cad_entity_count);
            for (uint32_t i = 0; i < cad_entity_count; ++i) {
                const GeoDxfCadEntityDesc& desc = cad_entities[i];
                if (desc.point_count == 0) continue;
                if (desc.point_offset > total_cad_points ||
                    desc.point_count > total_cad_points - desc.point_offset) {
                    return SetLastError(
                        GEO_STATUS_INVALID_ARGUMENT,
                        "DXF 导出参数非法：CAD 矢量顶点偏移超出坐标池边界",
                        true,
                        __func__);
                }

                DxfCadEntityInput ent;
                ent.kind = desc.kind;
                ent.closed = desc.closed;
                if (desc.utf8_name != nullptr) {
                    ent.name = desc.utf8_name;
                }
                ent.local_points.reserve(desc.point_count);
                for (uint32_t k = 0; k < desc.point_count; ++k) {
                    const size_t base = static_cast<size_t>(desc.point_offset + k) * 3u;
                    ent.local_points.emplace_back(
                        cad_points_xyz3[base + 0],
                        cad_points_xyz3[base + 1],
                        cad_points_xyz3[base + 2]);
                }
                unpacked_cad.push_back(std::move(ent));
            }
        }

        DxfExportStats stats;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);

        {
            // 全程仅持共享读锁，安全读取原地面、放坡面与已缓存的方格网/横断面成果
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const TiledTinSurface* base_tin_ptr = nullptr;
            if (base_tin_slot >= 0) {
                const SurfaceSlotData* sd = handle->FindSlot(base_tin_slot);
                if (sd != nullptr && sd->tin.IsValid()) {
                    base_tin_ptr = &sd->tin;
                }
            }

            const TiledTinSurface* grading_tin_ptr = nullptr;
            const SurfaceSlotData* gr_sd = handle->FindSlot(GEO_SURFACE_GRADING_DESIGN_ONLY);
            if (gr_sd != nullptr && gr_sd->tin.IsValid()) {
                grading_tin_ptr = &gr_sd->tin;
            }

            const GridEarthworkReport* grid_ptr =
                !handle->last_grid_earthwork_report.cells.empty()
                    ? &handle->last_grid_earthwork_report
                    : nullptr;
            const SectionEarthworkReport* section_ptr =
                !handle->last_section_earthwork_report.stations.empty()
                    ? &handle->last_section_earthwork_report
                    : nullptr;

            DxfExporter exporter;
            const OperationResult res = exporter.ExportLayeredDrawing(
                fs_path,
                handle->master_rtc,
                base_tin_ptr,
                grading_tin_ptr,
                grid_ptr,
                section_ptr,
                unpacked_cad,
                opts,
                stats);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        if (out_summary != nullptr) {
            out_summary->total_entities_written = stats.total_entities_written;
            out_summary->tin_faces_written = stats.tin_faces_written;
            out_summary->contour_segments_written = stats.contour_segments_written;
            out_summary->grid_cells_written = stats.grid_cells_written;
            out_summary->section_sheets_written = stats.section_sheets_written;
            out_summary->cad_entities_written = stats.cad_entities_written;
            out_summary->bytes_written = stats.bytes_written;
            out_summary->elapsed_seconds = stats.elapsed_seconds;
        }

        return SetLastError(GEO_STATUS_OK, "AutoCAD 分层 DXF 图纸导出成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "DXF 导出失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "DXF 导出失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("DXF 导出异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("DXF 导出异常: ") + ex.what());
    }
}

}  // extern "C"

