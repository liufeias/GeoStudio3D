cmake_minimum_required(VERSION 3.20)
# ==============================================================================
# 项目名称：GeoKernelCore（三维测绘点云、多期三角网、四大土方算量、核验出图、DXF双向导入、多地层剥离与水文分析内核）
# 版本：2.8.0（第四阶段：完成 C ABI 模块化拆分与全量深化分析引擎集成）
# ==============================================================================
project(GeoKernelCore
    VERSION 2.8.0
    DESCRIPTION "Enterprise C++20 Geospatial Point Cloud, TIN, Earthwork, Strata, Hydrology & CAD DXF Kernel"
    LANGUAGES CXX C
)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

option(GEO_BUILD_SHARED "构建为动态链接库 (.dll/.so/.dylib) 以供跨语言 C ABI 调用" ON)
option(GEO_BUILD_BENCHMARK "构建命令行亿级点云与土方放坡性能基准测试程序" ON)
option(GEO_ENABLE_ARCH_OPT "开启针对当前架构的 SIMD (AVX2/NEON) 向量化优化" ON)

set(CMAKE_ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/lib")
set(CMAKE_LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/lib")
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

if(WIN32)
    add_compile_definitions(_CRT_SECURE_NO_WARNINGS NOMINMAX WIN32_LEAN_AND_MEAN)
endif()

if(MSVC)
    add_compile_options(/utf-8 /W4 /wd4251 /permissive- /EHsc)
    add_compile_options(/fp:precise)
    if(GEO_ENABLE_ARCH_OPT AND CMAKE_SYSTEM_PROCESSOR MATCHES "AMD64|x86_64")
        add_compile_options(
            $<$<CONFIG:Release>:/O2>
            $<$<CONFIG:Release>:/arch:AVX2>
            $<$<CONFIG:RelWithDebInfo>:/O2>
            $<$<CONFIG:RelWithDebInfo>:/arch:AVX2>
        )
    else()
        add_compile_options(
            $<$<CONFIG:Release>:/O2>
            $<$<CONFIG:RelWithDebInfo>:/O2>
        )
    endif()
else()
    add_compile_options(-Wall -Wextra -Wpedantic)
    add_compile_options(-fno-fast-math)
    if(EMSCRIPTEN)
        add_compile_options(-O3 -msimd128 -pthread)
        add_link_options(-pthread -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB)
    else()
        if(GEO_ENABLE_ARCH_OPT)
            add_compile_options(
                $<$<CONFIG:Release>:-O3>
                $<$<CONFIG:Release>:-march=native>
                $<$<CONFIG:RelWithDebInfo>:-O3>
                $<$<CONFIG:RelWithDebInfo>:-march=native>
            )
        else()
            add_compile_options(
                $<$<CONFIG:Release>:-O3>
                $<$<CONFIG:RelWithDebInfo>:-O3>
            )
        endif()
    endif()
endif()

find_package(Threads REQUIRED)

# ------------------------------------------------------------------------------
# 严格声明模块化核心几何内核头文件与实现源文件路径（含第一~四阶段全部拆分模块）
# ------------------------------------------------------------------------------
set(GEO_KERNEL_HEADERS
    include/geo_kernel/core_types.hpp
    include/geo_kernel/diagnostics.hpp
    include/geo_kernel/exact_predicates.hpp
    include/geo_kernel/mmap_reader.hpp
    include/geo_kernel/dat_parser.hpp
    include/geo_kernel/sjw_io.hpp
    include/geo_kernel/point_octree.hpp
    include/geo_kernel/tiled_tin.hpp
    include/geo_kernel/tin_editor.hpp
    include/geo_kernel/tin_selection_ops.hpp
    include/geo_kernel/earthwork_calculator.hpp
    include/geo_kernel/grid_earthwork.hpp
    include/geo_kernel/section_earthwork.hpp
    include/geo_kernel/balance_elevation.hpp
    include/geo_kernel/verification_analysis.hpp
    include/geo_kernel/dxf_exporter.hpp
    include/geo_kernel/dxf_importer.hpp
    include/geo_kernel/strata_earthwork.hpp
    include/geo_kernel/hydrology_analysis.hpp
    include/geo_kernel/slope_grading.hpp
    include/geo_kernel/geo_kernel_c_api.h
    src/slope_grading_internal.hpp
    src/geo_kernel_c_api_internal.hpp
)

set(GEO_KERNEL_SOURCES
    src/diagnostics.cpp
    src/exact_predicates.cpp
    src/mmap_reader.cpp
    src/dat_parser.cpp
    src/sjw_io.cpp
    src/point_octree.cpp
    src/tiled_tin.cpp
    src/tin_editor.cpp
    src/tin_selection_ops.cpp
    src/earthwork_calculator.cpp
    src/grid_earthwork.cpp
    src/section_earthwork.cpp
    src/balance_elevation.cpp
    src/verification_analysis.cpp
    src/dxf_exporter.cpp
    src/dxf_importer.cpp
    src/strata_earthwork.cpp
    src/hydrology_analysis.cpp
    src/slope_grading_geometry.cpp
    src/slope_grading_daylight.cpp
    src/slope_grading.cpp
    src/geo_kernel_c_api.cpp
    src/geo_kernel_c_api_advanced.cpp
)

set(GEO_BENCHMARK_SOURCES
    src/main_benchmark.cpp
)

set(GEO_REQUIRED_FILES ${GEO_KERNEL_HEADERS} ${GEO_KERNEL_SOURCES})
if(GEO_BUILD_BENCHMARK)
    list(APPEND GEO_REQUIRED_FILES ${GEO_BENCHMARK_SOURCES})
endif()

set(GEO_MISSING_FILES "")
foreach(_REL_PATH IN LISTS GEO_REQUIRED_FILES)
    if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/${_REL_PATH}")
        list(APPEND GEO_MISSING_FILES "${_REL_PATH}")
    endif()
endforeach()

if(NOT "${GEO_MISSING_FILES}" STREQUAL "")
    string(REPLACE ";" "\n  - " _MISSING_LIST_STR "${GEO_MISSING_FILES}")
    message(FATAL_ERROR
        "\n======================================================================\n"
        "[CMake 严格路径校验失败] 以下项目文件在预期路径下不存在：\n"
        "  - ${_MISSING_LIST_STR}\n\n"
        "请确认上述文件已按完整相对路径提交并推送至当前 Git 仓库分支。\n"
        "======================================================================\n"
    )
endif()

if(GEO_BUILD_SHARED)
    add_library(GeoKernelCore SHARED ${GEO_KERNEL_HEADERS} ${GEO_KERNEL_SOURCES})
    target_compile_definitions(GeoKernelCore PRIVATE GEO_KERNEL_BUILD_SHARED GEO_KERNEL_EXPORTS)
else()
    add_library(GeoKernelCore STATIC ${GEO_KERNEL_HEADERS} ${GEO_KERNEL_SOURCES})
    target_compile_definitions(GeoKernelCore PUBLIC GEO_KERNEL_STATIC)
endif()

target_include_directories(GeoKernelCore
    PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
        $<INSTALL_INTERFACE:include>
)
target_link_libraries(GeoKernelCore PUBLIC Threads::Threads)

if(GEO_BUILD_BENCHMARK)
    add_executable(GeoKernelBench ${GEO_BENCHMARK_SOURCES})
    target_link_libraries(GeoKernelBench PRIVATE GeoKernelCore)
endif()

