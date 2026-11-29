#pragma once
/**
 * @file diagnostics.hpp
 * @brief 企业级 C++20 空间几何内核诊断、崩溃拦截、原生调用栈采集与作用域追踪引擎
 *
 * 核心诊断能力：
 *   1. 跨平台实时控制台安全直写（WriteDiagnosticToConsole）：
 *      - Windows 平台直接调用 Win32 `WriteConsoleW` / `WriteFile`，完全绕过 UCRT `FILE*`
 *        宽窄流模式断言；Linux / macOS 使用原生 `STDERR_FILENO` 原子输出；
 *      - 无论是否已挂接宿主日志回调，错误、崩溃与断言信息均能第一时间在控制台完整呈现。
 *   2. Windows Debug CRT 断言钩子 + SEH 致命异常捕获 + 无效参数拦截：
 *      - 在 Debug 模式下通过 `_CrtSetReportHook2` 捕获 STL 越界（如 `vector subscript out of range`）
 *        及所有 CRT 断言，立即在控制台打印断言位置、表达式及完整的原生函数调用栈（含源文件名与行号）；
 *      - 在 Release / Debug 模式下统一捕获空指针解引用、除零、栈溢出等致命信号/异常并打印堆栈。
 *   3. 零开销作用域追踪器（ScopedDiagContext）与安全越界检查宏（GEO_CHECK_INDEX）：
 *      - 对核心几何算法（放坡、三角网缝合、土方叠加）提供带上下文参数的越界前置防御，
 *        将不可恢复的进程崩溃转化为带有详细中文排查信息的受控 `OperationResult`。
 */

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>

#include "geo_kernel/core_types.hpp"

namespace geo_kernel {

/**
 * @brief 安装进程级崩溃、CRT 断言、无效参数及未捕获异常诊断钩子（线程安全，可重复调用）
 */
GEO_API void InstallGlobalCrashDiagnostics() noexcept;

/**
 * @brief 采集当前线程原生 C++ 调用栈文本（自动解析函数符号名、源文件路径与行号）
 * @param skip_frames 跳过顶部帧数（默认跳过本函数自身）
 * @param max_frames 最大采集栈帧深度（默认 32 层）
 */
[[nodiscard]] GEO_API std::string CaptureCallStackString(
    uint32_t skip_frames = 1,
    uint32_t max_frames = 32) noexcept;

/**
 * @brief 直接向操作系统控制台（标准错误流）安全输出 UTF-8 诊断文本（绕过 CRT stdio 缓冲与断言）
 */
GEO_API void WriteDiagnosticToConsole(std::string_view utf8_text) noexcept;

/**
 * @brief 输出带时间戳、模块名、源码位置与完整调用栈的详细错误报告（同时写控制台与日志回调）
 */
GEO_API void ReportDetailedError(
    const char* module_name,
    const char* file_path,
    int line_no,
    const char* func_name,
    std::string_view error_message,
    bool include_stack_trace = true) noexcept;

/**
 * @brief 轻量级作用域执行追踪守卫：记录关键算法入口、耗时及异常退出时的参数上下文
 */
class GEO_API ScopedDiagContext {
public:
    ScopedDiagContext(
        const char* module_name,
        const char* func_name,
        std::string context_info) noexcept;
    ~ScopedDiagContext() noexcept;

    ScopedDiagContext(const ScopedDiagContext&) = delete;
    ScopedDiagContext& operator=(const ScopedDiagContext&) = delete;

    /**
     * @brief 标记本作用域正常结束（析构时仅打印精简成功耗时，不触发失败告警）
     */
    void MarkSucceeded() noexcept { succeeded_ = true; }

    /**
     * @brief 记录失败原因（析构时自动向控制台输出完整参数上下文与耗时）
     */
    void MarkFailed(std::string reason) noexcept;

private:
    const char* module_name_ = "KERNEL";
    const char* func_name_ = "";
    std::string context_info_;
    std::string fail_reason_;
    int64_t start_steady_ns_ = 0;
    bool succeeded_ = false;
};

}  // namespace geo_kernel

/**
 * @brief 带自动调用栈采集的详细错误上报宏（同时写入控制台与宿主日志文件）
 */
#define GEO_REPORT_DETAILED_ERROR(module_literal, msg_expr) \
    ::geo_kernel::ReportDetailedError(                      \
        (module_literal), __FILE__, __LINE__, __func__, (msg_expr), true)

/**
 * @brief 容器安全下标校验宏：在越界发生前立即拦截、输出完整堆栈并返回内部错误结果，绝不触发 STL 断言崩溃
 */
#define GEO_CHECK_INDEX(module_literal, idx_expr, size_expr, desc_literal)                         \
    do {                                                                                           \
        const size_t _geo_idx_val = static_cast<size_t>(idx_expr);                                 \
        const size_t _geo_sz_val = static_cast<size_t>(size_expr);                                 \
        if (_geo_idx_val >= _geo_sz_val) {                                                         \
            const std::string _geo_err_msg = std::string("检测到数组下标越界保护触发 [") +         \
                (desc_literal) + "]: index=" + std::to_string(_geo_idx_val) +                      \
                ", size=" + std::to_string(_geo_sz_val);                                           \
            GEO_REPORT_DETAILED_ERROR((module_literal), _geo_err_msg);                             \
            return ::geo_kernel::OperationResult::Fail(                                            \
                ::geo_kernel::StatusCode::kInternalError, _geo_err_msg);                           \
        }                                                                                          \
    } while (false)

