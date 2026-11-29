/**
 * @file diagnostics.cpp
 * @brief 企业级 C++20 跨平台崩溃诊断、Windows Debug CRT 断言拦截与原生堆栈符号解析实现
 *
 * 工程健壮性细节：
 *   1. Windows 平台动态装载 `dbghelp.dll` 解析函数名与源码行号，无需额外修改链接库依赖，
 *      同时使用全局互斥锁保护 DbgHelp 非线程安全状态；
 *   2. Windows Debug 编译下自动注册 `_CrtSetReportHook2`，当任何 STL 断言或 CRT 断言发生时，
 *      在弹窗出现前立即向控制台输出完整的中文诊断横幅、断言详情及完整 C++ 调用栈；
 *   3. 注册 `SetUnhandledExceptionFilter`（Windows SEH）与 POSIX 致命信号处理器（Linux/macOS），
 *      确保访问违例、除零等硬崩溃在退出前仍能把精准调用栈打印到终端与日志文件；
 *   4. 所有日志直写路径均采用底层 OS 句柄（`WriteConsoleW` / `WriteFile` / `write`），
 *      绝不混用 `std::cerr` / `fprintf` 导致 Windows UCRT 流模式冲突。
 */

#include "geo_kernel/diagnostics.hpp"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <exception>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>

#if defined(_WIN32)
    #if !defined(NOMINMAX)
        #define NOMINMAX
    #endif
    #if !defined(WIN32_LEAN_AND_MEAN)
        #define WIN32_LEAN_AND_MEAN
    #endif
    #include <windows.h>
    #include <dbghelp.h>
    #if defined(_MSC_VER)
        #include <crtdbg.h>
    #endif
#elif !defined(__EMSCRIPTEN__)
    #include <csignal>
    #include <execinfo.h>
    #include <unistd.h>
#endif

namespace geo_kernel {
namespace {

std::atomic<bool> g_diagnostics_installed{false};
std::mutex g_symbol_mutex;
std::mutex g_console_write_mutex;

/**
 * @brief 格式化本地高精度时间戳 YYYY-MM-DD HH:MM:SS.mmm
 */
std::string FormatCurrentTimestamp() noexcept {
    try {
        const auto now = std::chrono::system_clock::now();
        const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                            now.time_since_epoch()) %
                        1000;
        const std::time_t tt = std::chrono::system_clock::to_time_t(now);
        std::tm local_tm{};
#if defined(_WIN32)
        ::localtime_s(&local_tm, &tt);
#else
        ::localtime_r(&tt, &local_tm);
#endif
        char buf[64];
        std::snprintf(
            buf,
            sizeof(buf),
            "%04d-%02d-%02d %02d:%02d:%02d.%03d",
            local_tm.tm_year + 1900,
            local_tm.tm_mon + 1,
            local_tm.tm_mday,
            local_tm.tm_hour,
            local_tm.tm_min,
            local_tm.tm_sec,
            static_cast<int>(ms.count()));
        return std::string(buf);
    } catch (...) {
        return "0000-00-00 00:00:00.000";
    }
}

/**
 * @brief 提取路径中的纯文件名，方便控制台清晰阅读
 */
std::string_view ShortFileName(const char* path) noexcept {
    if (path == nullptr) {
        return "unknown";
    }
    std::string_view sv(path);
    const size_t pos = sv.find_last_of("/\\");
    return (pos == std::string_view::npos) ? sv : sv.substr(pos + 1);
}

#if defined(_WIN32)

/**
 * @brief 动态加载 dbghelp.dll 并缓存符号解析函数指针（零静态链接侵入）
 */
struct DbgHelpApi {
    using SymInitializeFn = BOOL(WINAPI*)(HANDLE, PCSTR, BOOL);
    using SymSetOptionsFn = DWORD(WINAPI*)(DWORD);
    using SymFromAddrFn = BOOL(WINAPI*)(HANDLE, DWORD64, PDWORD64, PSYMBOL_INFO);
    using SymGetLineFromAddr64Fn = BOOL(WINAPI*)(HANDLE, DWORD64, PDWORD, PIMAGEHLP_LINE64);

    HMODULE module = nullptr;
    SymInitializeFn sym_init = nullptr;
    SymSetOptionsFn sym_set_options = nullptr;
    SymFromAddrFn sym_from_addr = nullptr;
    SymGetLineFromAddr64Fn sym_get_line = nullptr;
    bool initialized = false;

    void EnsureLoaded() noexcept {
        if (initialized) {
            return;
        }
        initialized = true;
        module = ::LoadLibraryA("dbghelp.dll");
        if (module == nullptr) {
            return;
        }
        sym_init = reinterpret_cast<SymInitializeFn>(
            reinterpret_cast<void*>(::GetProcAddress(module, "SymInitialize")));
        sym_set_options = reinterpret_cast<SymSetOptionsFn>(
            reinterpret_cast<void*>(::GetProcAddress(module, "SymSetOptions")));
        sym_from_addr = reinterpret_cast<SymFromAddrFn>(
            reinterpret_cast<void*>(::GetProcAddress(module, "SymFromAddr")));
        sym_get_line = reinterpret_cast<SymGetLineFromAddr64Fn>(
            reinterpret_cast<void*>(::GetProcAddress(module, "SymGetLineFromAddr64")));

        if (sym_set_options != nullptr) {
            sym_set_options(SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS | SYMOPT_LOAD_LINES);
        }
        if (sym_init != nullptr) {
            sym_init(::GetCurrentProcess(), nullptr, TRUE);
        }
    }
};

DbgHelpApi& GetDbgHelpApi() noexcept {
    static DbgHelpApi api;
    api.EnsureLoaded();
    return api;
}

const char* DescribeWin32ExceptionCode(DWORD code) noexcept {
    switch (code) {
        case EXCEPTION_ACCESS_VIOLATION:
            return "内存访问违例 (EXCEPTION_ACCESS_VIOLATION)";
        case EXCEPTION_ARRAY_BOUNDS_EXCEEDED:
            return "硬件数组越界 (EXCEPTION_ARRAY_BOUNDS_EXCEEDED)";
        case EXCEPTION_DATATYPE_MISALIGNMENT:
            return "数据类型对齐异常 (EXCEPTION_DATATYPE_MISALIGNMENT)";
        case EXCEPTION_FLT_DIVIDE_BY_ZERO:
            return "浮点除零异常 (EXCEPTION_FLT_DIVIDE_BY_ZERO)";
        case EXCEPTION_INT_DIVIDE_BY_ZERO:
            return "整数除零异常 (EXCEPTION_INT_DIVIDE_BY_ZERO)";
        case EXCEPTION_ILLEGAL_INSTRUCTION:
            return "非法 CPU 指令 (EXCEPTION_ILLEGAL_INSTRUCTION)";
        case EXCEPTION_STACK_OVERFLOW:
            return "调用栈溢出 (EXCEPTION_STACK_OVERFLOW)";
        default:
            return "未知 Windows SEH 结构化异常";
    }
}

LONG WINAPI GeoUnhandledSehFilter(EXCEPTION_POINTERS* ep) noexcept {
    try {
        const DWORD code = (ep != nullptr && ep->ExceptionRecord != nullptr)
                               ? ep->ExceptionRecord->ExceptionCode
                               : 0;
        const void* addr = (ep != nullptr && ep->ExceptionRecord != nullptr)
                               ? ep->ExceptionRecord->ExceptionAddress
                               : nullptr;

        char header[512];
        std::snprintf(
            header,
            sizeof(header),
            "\n==================== [GeoKernelCore 致命 SEH 异常崩溃报告] ====================\n"
            "时间: %s | 异常码: 0x%08lX (%s) | 异常地址: %p\n",
            FormatCurrentTimestamp().c_str(),
            static_cast<unsigned long>(code),
            DescribeWin32ExceptionCode(code),
            addr);

        std::string report(header);
        report.append("原生调用栈回溯:\n");
        report.append(CaptureCallStackString(1, 32));
        report.append("===============================================================================\n");

        WriteDiagnosticToConsole(report);
        GEO_LOG_ERROR("%s", report.c_str());
    } catch (...) {
        // 崩溃路径严禁二次抛出异常
    }
    return EXCEPTION_CONTINUE_SEARCH;
}

#if defined(_MSC_VER)
void __cdecl GeoInvalidParameterHandler(
    const wchar_t* expression,
    const wchar_t* function,
    const wchar_t* file,
    unsigned int line,
    uintptr_t reserved) noexcept {
    (void)reserved;
    try {
        auto wide_to_utf8 = [](const wchar_t* ws) -> std::string {
            if (ws == nullptr) return "(null)";
            const int len = ::WideCharToMultiByte(
                CP_UTF8, 0, ws, -1, nullptr, 0, nullptr, nullptr);
            if (len <= 1) return "";
            std::string out(static_cast<size_t>(len - 1), '\0');
            ::WideCharToMultiByte(
                CP_UTF8, 0, ws, -1, out.data(), len, nullptr, nullptr);
            return out;
        };

        std::string report;
        report.append("\n==================== [GeoKernelCore CRT 非法参数拦截报告] ====================\n");
        report.append("时间: " + FormatCurrentTimestamp() + "\n");
        report.append("表达式: " + wide_to_utf8(expression) + "\n");
        report.append("函数名: " + wide_to_utf8(function) + "\n");
        report.append("源码位置: " + wide_to_utf8(file) + ":" + std::to_string(line) + "\n");
        report.append("原生调用栈回溯:\n");
        report.append(CaptureCallStackString(1, 32));
        report.append("==============================================================================\n");

        WriteDiagnosticToConsole(report);
        GEO_LOG_ERROR("%s", report.c_str());
    } catch (...) {
    }
}

#if defined(_DEBUG)
int __cdecl GeoCrtDebugReportHook(
    int report_type,
    char* message,
    int* return_value) noexcept {
    (void)return_value;
    if (report_type == _CRT_ASSERT || report_type == _CRT_ERROR) {
        try {
            const char* type_name = (report_type == _CRT_ASSERT) ? "CRT_ASSERT" : "CRT_ERROR";
            std::string report;
            report.append("\n================ [GeoKernelCore Debug CRT 断言拦截详情] ================\n");
            report.append("时间: " + FormatCurrentTimestamp() + " | 类型: " + type_name + "\n");
            report.append("断言详情: ");
            report.append(message != nullptr ? message : "(空)");
            if (report.empty() || report.back() != '\n') {
                report.push_back('\n');
            }
            report.append("原生调用栈回溯（请重点关注 GeoKernelCore 内首个业务函数帧）:\n");
            report.append(CaptureCallStackString(2, 32));
            report.append("========================================================================\n");

            WriteDiagnosticToConsole(report);
            GEO_LOG_ERROR("%s", report.c_str());
        } catch (...) {
        }
    }
    // 返回 FALSE 以保留默认调试器通知行为，同时确保完整堆栈已落盘与输出至控制台
    return FALSE;
}
#endif  // defined(_DEBUG)
#endif  // defined(_MSC_VER)

#elif !defined(__EMSCRIPTEN__)

void GeoPosixSignalHandler(int sig_num) noexcept {
    const char* sig_name = "UNKNOWN_SIGNAL";
    switch (sig_num) {
        case SIGSEGV: sig_name = "SIGSEGV (内存越界/空指针段错误)"; break;
        case SIGABRT: sig_name = "SIGABRT (异常中止/断言失败)"; break;
        case SIGFPE:  sig_name = "SIGFPE (算术/除零异常)"; break;
        default: break;
    }
    std::string report = "\n================ [GeoKernelCore POSIX 崩溃信号报告] ================\n";
    report.append("信号: ");
    report.append(sig_name);
    report.append("\n调用栈:\n");
    report.append(CaptureCallStackString(1, 32));
    report.append("====================================================================\n");
    WriteDiagnosticToConsole(report);
    std::signal(sig_num, SIG_DFL);
    std::raise(sig_num);
}

#endif

void GeoTerminateHandler() noexcept {
    try {
        std::string report =
            "\n================ [GeoKernelCore std::terminate 未捕获异常终止报告] ================\n";
        report.append("时间: " + FormatCurrentTimestamp() + "\n");
        if (const std::exception_ptr eptr = std::current_exception()) {
            try {
                std::rethrow_exception(eptr);
            } catch (const std::exception& ex) {
                report.append(std::string("未捕获异常信息: ") + ex.what() + "\n");
            } catch (...) {
                report.append("未捕获未知类型 C++ 异常\n");
            }
        }
        report.append("原生调用栈回溯:\n");
        report.append(CaptureCallStackString(1, 32));
        report.append("===================================================================================\n");

        WriteDiagnosticToConsole(report);
        GEO_LOG_ERROR("%s", report.c_str());
    } catch (...) {
    }
    std::abort();
}

}  // namespace

void WriteDiagnosticToConsole(std::string_view utf8_text) noexcept {
    if (utf8_text.empty()) {
        return;
    }
    std::lock_guard<std::mutex> lock(g_console_write_mutex);
#if defined(_WIN32)
    HANDLE h_err = ::GetStdHandle(STD_ERROR_HANDLE);
    if (h_err == nullptr || h_err == INVALID_HANDLE_VALUE) {
        h_err = ::GetStdHandle(STD_OUTPUT_HANDLE);
    }
    if (h_err != nullptr && h_err != INVALID_HANDLE_VALUE) {
        DWORD mode = 0;
        if (::GetConsoleMode(h_err, &mode) != 0) {
            // 交互式控制台窗口：通过 UTF-16 WriteConsoleW 直接输出清晰中文
            const int wlen = ::MultiByteToWideChar(
                CP_UTF8, 0, utf8_text.data(), static_cast<int>(utf8_text.size()), nullptr, 0);
            if (wlen > 0) {
                try {
                    std::wstring wbuf(static_cast<size_t>(wlen), L'\0');
                    ::MultiByteToWideChar(
                        CP_UTF8,
                        0,
                        utf8_text.data(),
                        static_cast<int>(utf8_text.size()),
                        wbuf.data(),
                        wlen);
                    DWORD written = 0;
                    ::WriteConsoleW(
                        h_err, wbuf.data(), static_cast<DWORD>(wbuf.size()), &written, nullptr);
                } catch (...) {
                }
            }
        } else {
            // 重定向管道或文件句柄：直接按原始 UTF-8 字节流写入
            DWORD written = 0;
            ::WriteFile(
                h_err,
                utf8_text.data(),
                static_cast<DWORD>(utf8_text.size()),
                &written,
                nullptr);
        }
    }
#elif !defined(__EMSCRIPTEN__)
    const ssize_t ignored = ::write(STDERR_FILENO, utf8_text.data(), utf8_text.size());
    (void)ignored;
#else
    std::fwrite(utf8_text.data(), 1, utf8_text.size(), stderr);
    std::fflush(stderr);
#endif
}

std::string CaptureCallStackString(uint32_t skip_frames, uint32_t max_frames) noexcept {
    try {
        const uint32_t clamped_max = (std::min)(max_frames, 62u);
        std::ostringstream oss;

#if defined(_WIN32)
        void* frames[64]{};
        const USHORT captured = ::CaptureStackBackTrace(
            static_cast<DWORD>(skip_frames + 1),
            static_cast<DWORD>(clamped_max),
            frames,
            nullptr);

        std::lock_guard<std::mutex> sym_lock(g_symbol_mutex);
        DbgHelpApi& api = GetDbgHelpApi();
        const HANDLE process = ::GetCurrentProcess();

        alignas(SYMBOL_INFO) char sym_storage[sizeof(SYMBOL_INFO) + 256]{};
        auto* sym_info = reinterpret_cast<SYMBOL_INFO*>(sym_storage);
        sym_info->SizeOfStruct = sizeof(SYMBOL_INFO);
        sym_info->MaxNameLen = 255;

        for (USHORT i = 0; i < captured; ++i) {
            const auto addr = reinterpret_cast<DWORD64>(frames[i]);
            oss << "  #" << i << "  0x" << std::hex << addr << std::dec << "  ";

            DWORD64 disp = 0;
            if (api.sym_from_addr != nullptr &&
                api.sym_from_addr(process, addr, &disp, sym_info) != 0) {
                oss << sym_info->Name << " (+0x" << std::hex << disp << std::dec << ")";
            } else {
                oss << "<未知符号>";
            }

            if (api.sym_get_line != nullptr) {
                IMAGEHLP_LINE64 line_info{};
                line_info.SizeOfStruct = sizeof(IMAGEHLP_LINE64);
                DWORD line_disp = 0;
                if (api.sym_get_line(process, addr, &line_disp, &line_info) != 0 &&
                    line_info.FileName != nullptr) {
                    oss << "  [" << ShortFileName(line_info.FileName)
                        << ":" << line_info.LineNumber << "]";
                }
            }
            oss << "\n";
        }
#elif !defined(__EMSCRIPTEN__)
        void* frames[64]{};
        const int captured = ::backtrace(frames, static_cast<int>(clamped_max));
        char** symbols = ::backtrace_symbols(frames, captured);
        for (int i = static_cast<int>(skip_frames); i < captured; ++i) {
            oss << "  #" << (i - static_cast<int>(skip_frames)) << "  "
                << (symbols != nullptr && symbols[i] != nullptr ? symbols[i] : "<unknown>")
                << "\n";
        }
        if (symbols != nullptr) {
            std::free(symbols);
        }
#else
        (void)skip_frames;
        (void)clamped_max;
        oss << "  (WebAssembly 环境不支持原生 C++ 调用栈符号解析)\n";
#endif
        return oss.str();
    } catch (...) {
        return "  (采集调用栈时发生内存不足)\n";
    }
}

void InstallGlobalCrashDiagnostics() noexcept {
    bool expected = false;
    if (!g_diagnostics_installed.compare_exchange_strong(expected, true)) {
        return;
    }

    std::set_terminate(GeoTerminateHandler);

#if defined(_WIN32)
    ::SetUnhandledExceptionFilter(GeoUnhandledSehFilter);
    #if defined(_MSC_VER)
    ::_set_invalid_parameter_handler(GeoInvalidParameterHandler);
        #if defined(_DEBUG)
    ::_CrtSetReportHook2(_CRT_RPTHOOK_INSTALL, GeoCrtDebugReportHook);
        #endif
    #endif
#elif !defined(__EMSCRIPTEN__)
    std::signal(SIGSEGV, GeoPosixSignalHandler);
    std::signal(SIGABRT, GeoPosixSignalHandler);
    std::signal(SIGFPE, GeoPosixSignalHandler);
#endif

    GEO_LOG_INFO("[DIAG] 已安装进程级崩溃诊断、断言拦截与原生调用栈追踪引擎");
}

void ReportDetailedError(
    const char* module_name,
    const char* file_path,
    int line_no,
    const char* func_name,
    std::string_view error_message,
    bool include_stack_trace) noexcept {
    try {
        std::ostringstream oss;
        oss << "\n-------------------- [GeoKernelCore 详细错误诊断] --------------------\n"
            << "时间    : " << FormatCurrentTimestamp() << "\n"
            << "模块    : " << (module_name != nullptr ? module_name : "KERNEL") << "\n"
            << "位置    : " << ShortFileName(file_path) << ":" << line_no
            << " (" << (func_name != nullptr ? func_name : "") << ")\n"
            << "线程 ID : " << std::this_thread::get_id() << "\n"
            << "错误详情: " << error_message << "\n";
        if (include_stack_trace) {
            oss << "调用栈  :\n" << CaptureCallStackString(1, 20);
        }
        oss << "----------------------------------------------------------------------\n";

        const std::string full = oss.str();
        WriteDiagnosticToConsole(full);
        detail::WriteKernelLog(3, file_path, line_no, func_name, full);
    } catch (...) {
    }
}

ScopedDiagContext::ScopedDiagContext(
    const char* module_name,
    const char* func_name,
    std::string context_info) noexcept
    : module_name_(module_name != nullptr ? module_name : "KERNEL"),
      func_name_(func_name != nullptr ? func_name : ""),
      context_info_(std::move(context_info)) {
    const auto now = std::chrono::steady_clock::now().time_since_epoch();
    start_steady_ns_ =
        std::chrono::duration_cast<std::chrono::nanoseconds>(now).count();
    GEO_LOG_INFO("[%s] 进入 %s | 参数: %s", module_name_, func_name_, context_info_.c_str());
}

void ScopedDiagContext::MarkFailed(std::string reason) noexcept {
    succeeded_ = false;
    fail_reason_ = std::move(reason);
}

ScopedDiagContext::~ScopedDiagContext() noexcept {
    try {
        const auto now = std::chrono::steady_clock::now().time_since_epoch();
        const int64_t end_ns =
            std::chrono::duration_cast<std::chrono::nanoseconds>(now).count();
        const double elapsed_ms = static_cast<double>(end_ns - start_steady_ns_) / 1e6;

        if (succeeded_) {
            GEO_LOG_INFO(
                "[%s] 完成 %s | 耗时: %.2f ms",
                module_name_,
                func_name_,
                elapsed_ms);
        } else {
            std::ostringstream oss;
            oss << "[" << module_name_ << "] 执行失败 " << func_name_
                << " | 耗时: " << elapsed_ms << " ms\n"
                << "  入参上下文: " << context_info_ << "\n"
                << "  失败原因  : " << (fail_reason_.empty() ? "未标记成功即提前退出/发生异常" : fail_reason_)
                << "\n";
            const std::string msg = oss.str();
            WriteDiagnosticToConsole(msg);
            GEO_LOG_ERROR("%s", msg.c_str());
        }
    } catch (...) {
    }
}

}  // namespace geo_kernel

