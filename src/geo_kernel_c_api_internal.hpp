#pragma once
/**
 * @file geo_kernel_c_api_internal.hpp
 * @brief 空间几何内核 C ABI 内部跨编译单元共享状态、混合撤销历史与安全封送工具 (v2.8.0)
 *
 * 模块化拆分说明：
 *   本头文件仅供 `src/geo_kernel_c_api.cpp`（基础几何/算量/放坡接口）与
 *   `src/geo_kernel_c_api_advanced.cpp`（第三、四阶段核验/DXF双向读写/多地层/水文/量测接口）
 *   内部共享，不对外暴露至 SDK `include/` 目录，确保单一职责与零 ODR 冲突：
 *     - 统一管理 `GeoProjectOpaque` 会话上下文及全部缓存（方格网、横断面、实时剖面、3D 热力图、
 *       DXF 导入结果池、多地层剥离报告、水文积水与流向场）；
 *     - 提供 UTF-8 字符边界安全的定长缓冲区拷贝函数 `CopyUtf8SafeToFixedBuffer`，避免中文图层名
 *       或岩土层名称被截断在多字节中间产生乱码；
 *     - 提供统一线程局部错误信息记录与控制台/日志文件诊断汇聚函数。
 */

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <memory>
#include <shared_mutex>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "geo_kernel/core_types.hpp"
#include "geo_kernel/dat_parser.hpp"
#include "geo_kernel/dxf_importer.hpp"
#include "geo_kernel/geo_kernel_c_api.h"
#include "geo_kernel/grid_earthwork.hpp"
#include "geo_kernel/hydrology_analysis.hpp"
#include "geo_kernel/point_octree.hpp"
#include "geo_kernel/section_earthwork.hpp"
#include "geo_kernel/strata_earthwork.hpp"
#include "geo_kernel/tiled_tin.hpp"
#include "geo_kernel/tin_editor.hpp"
#include "geo_kernel/verification_analysis.hpp"

namespace geo_kernel::c_api_internal {

/// 单个槽位允许保存的最大全网快照 Undo 层数（防止超大三角网反复整网删面耗尽内存）
inline constexpr size_t kMaxMeshSnapshotUndoLevels = 16;

/// 判断槽位编号是否为系统保留的放坡派生槽位（槽位 2=放坡设计面，槽位 3=缝合完整地形）
inline bool IsSystemDerivedSlot(int32_t slot_id) noexcept {
    return slot_id == GEO_SURFACE_GRADING_DESIGN_ONLY ||
           slot_id == GEO_SURFACE_GRADING_MERGED_TERRAIN;
}

/// 将内部 StatusCode 映射为 C ABI 状态码枚举
inline GeoStatus ToCStatus(StatusCode code) noexcept {
    return static_cast<GeoStatus>(static_cast<int32_t>(code));
}

/// UTF-8 字符边界安全拷贝至定长 C 字符串数组（永不越界、永不截断中文多字节编码、恒以 '\0' 结尾）
inline void CopyUtf8SafeToFixedBuffer(char* dst, size_t dst_cap, const std::string& src) noexcept {
    if (dst == nullptr || dst_cap == 0) return;
    if (src.empty()) {
        dst[0] = '\0';
        return;
    }
    size_t copy_len = (std::min)(src.size(), dst_cap - 1u);
    // 若发生截断且落点在 UTF-8 续字节 (10xxxxxx) 上，向前退回至完整多字节字符起点
    if (copy_len < src.size()) {
        while (copy_len > 0 && (static_cast<unsigned char>(src[copy_len]) & 0xC0u) == 0x80u) {
            --copy_len;
        }
    }
    if (copy_len > 0) {
        std::memcpy(dst, src.data(), copy_len);
    }
    dst[copy_len] = '\0';
}

// 以下共享辅助函数定义于 `src/geo_kernel_c_api.cpp`，供全部 C ABI 编译单元统一调用
GeoStatus SetLastError(
    GeoStatus status,
    std::string msg,
    bool log_error_to_console = false,
    const char* api_name = nullptr) noexcept;

GeoStatus SetLastErrorFromResult(
    const OperationResult& res,
    const char* api_name = nullptr) noexcept;

std::filesystem::path Utf8ToFilesystemPath(const char* utf8_str);
std::vector<Vec3d> UnpackVec3Array(const double* xyz_array, uint32_t point_count);
void ShiftPointsToMasterRtc(std::vector<SurveyPoint>& points, const Vec3d& delta);

/**
 * @brief 三角网轻量级全网快照（用于批量删面/清网的可逆 Undo/Redo 恢复）
 */
struct TinMeshSnapshotData {
    bool valid = false;
    double tile_size = 128.0;
    std::vector<TinVertex> vertices;
    std::vector<TinTriangle> active_triangles;
};

TinMeshSnapshotData CaptureTinMeshSnapshot(const TiledTinSurface& tin);
OperationResult RestoreTinMeshSnapshot(const TinMeshSnapshotData& snap, TiledTinSurface& tin);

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

/**
 * @brief DXF 双向导入扁平化高速缓存（避免两段式读取时重复展平顶点数组）
 */
struct DxfImportFlatCache {
    std::vector<GeoDxfImportedEntityInfo> entities;
    std::vector<GeoDxfImportedVertexC> vertices;

    void Clear() noexcept {
        entities.clear();
        vertices.clear();
    }
};

}  // namespace geo_kernel::c_api_internal

// ==============================================================================
// 工程上下文不透明结构体完整定义（跨编译单元共享，严格一处定义）
// ==============================================================================
struct GeoProjectOpaque {
    mutable std::shared_mutex rw_mutex;
    geo_kernel::RtcTransform master_rtc;
    int32_t next_dynamic_slot_id = GEO_SURFACE_USER_PERIOD_START;
    std::unordered_map<int32_t, std::unique_ptr<geo_kernel::c_api_internal::SurfaceSlotData>> slots;

    // 第二阶段：最近一次方格网法与横断面法算量明细缓存
    geo_kernel::GridEarthworkReport last_grid_earthwork_report;
    geo_kernel::SectionEarthworkReport last_section_earthwork_report;

    // 第三阶段：最近一次多期实时剖面对比报告与填挖高差 3D 红蓝热力网格缓存
    geo_kernel::MultiPeriodProfileReport last_profile_report;
    geo_kernel::CutFillHeatmapMesh last_heatmap_mesh;

    // 第四阶段：最近一次 DXF 双向导入扁平缓存、多地层剥离计量报告与场地水文排水分析报告
    geo_kernel::c_api_internal::DxfImportFlatCache last_dxf_import_cache;
    geo_kernel::StrataEarthworkReport last_strata_report;
    geo_kernel::HydrologyAnalysisReport last_hydrology_report;

    const geo_kernel::c_api_internal::SurfaceSlotData* FindSlot(int32_t slot_id) const noexcept {
        auto it = slots.find(slot_id);
        return (it != slots.end()) ? it->second.get() : nullptr;
    }

    geo_kernel::c_api_internal::SurfaceSlotData* FindSlotMut(int32_t slot_id) noexcept {
        auto it = slots.find(slot_id);
        return (it != slots.end()) ? it->second.get() : nullptr;
    }

    geo_kernel::c_api_internal::SurfaceSlotData& GetOrCreateSlot(int32_t slot_id) {
        auto& ptr = slots[slot_id];
        if (!ptr) {
            ptr = std::make_unique<geo_kernel::c_api_internal::SurfaceSlotData>();
            ptr->rtc_transform = master_rtc;
        }
        return *ptr;
    }

    bool HasAnyLoadedUserPeriod() const noexcept {
        for (const auto& kv : slots) {
            if (geo_kernel::c_api_internal::IsSystemDerivedSlot(kv.first) || !kv.second) {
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
        last_dxf_import_cache.Clear();
        last_strata_report = geo_kernel::StrataEarthworkReport{};
        last_hydrology_report = geo_kernel::HydrologyAnalysisReport{};
    }
};

