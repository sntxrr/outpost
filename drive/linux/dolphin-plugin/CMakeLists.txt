cmake_minimum_required(VERSION 3.22)

project(outpost-drive-dolphin-plugin VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

set(CMAKE_AUTOMOC ON)
set(CMAKE_AUTORCC OFF)
set(CMAKE_AUTOUIC OFF)

find_package(ECM 6.0.0 REQUIRED NO_MODULE)
set(CMAKE_MODULE_PATH ${ECM_MODULE_PATH})

include(KDEInstallDirs)
include(KDECMakeSettings)
include(KDECompilerSettings NO_POLICY_SCOPE)
include(GenerateExportHeader)
include(CTest)

find_package(Qt6 6.5 REQUIRED COMPONENTS
    Core
    Gui
    Network
    Widgets
)
if(BUILD_TESTING)
    find_package(Qt6 6.5 REQUIRED COMPONENTS Test)
endif()

find_package(KF6 6.0 REQUIRED COMPONENTS
    CoreAddons
    KIO
)

set(OUTPOST_DRIVE_PRIVATE_LIBDIR "${KDE_INSTALL_LIBDIR}/outpost-drive")
file(RELATIVE_PATH OUTPOST_OVERLAY_TO_PRIVATE_LIBDIR
    "/${KDE_INSTALL_PLUGINDIR}/kf6/overlayicon"
    "/${OUTPOST_DRIVE_PRIVATE_LIBDIR}"
)
file(RELATIVE_PATH OUTPOST_ACTION_TO_PRIVATE_LIBDIR
    "/${KDE_INSTALL_PLUGINDIR}/kf6/kfileitemaction"
    "/${OUTPOST_DRIVE_PRIVATE_LIBDIR}"
)

function(outpost_apply_strict_warnings target_name)
    target_compile_options(${target_name} PRIVATE
        -Wall
        -Wextra
        -Wpedantic
        -Wnon-virtual-dtor
        -Woverloaded-virtual
        -Wshadow
    )
endfunction()

# Shared non-blocking QLocalSocket helper library + canonical emblem mapper
add_library(outpost_drive_dolphin_ipc SHARED
    src/ipc/outpost_drive_emblems.cpp
    src/ipc/outpost_drive_ipc_client.cpp
)
outpost_apply_strict_warnings(outpost_drive_dolphin_ipc)

# Keep the shared helper mapped for process lifetime so the QCoreApplication-owned
# singleton can never execute its destructor from unloaded code.
target_link_options(outpost_drive_dolphin_ipc PRIVATE "-Wl,-z,nodelete")

generate_export_header(outpost_drive_dolphin_ipc
    BASE_NAME outpost_drive_dolphin_ipc
    EXPORT_FILE_NAME "${CMAKE_CURRENT_BINARY_DIR}/outpost_drive_dolphin_ipc_export.h"
)

target_include_directories(outpost_drive_dolphin_ipc
    PUBLIC
        "${CMAKE_CURRENT_SOURCE_DIR}/src/ipc"
        "${CMAKE_CURRENT_BINARY_DIR}"
)

target_link_libraries(outpost_drive_dolphin_ipc
    PUBLIC
        Qt6::Core
        Qt6::Gui
        Qt6::Network
)

set_target_properties(outpost_drive_dolphin_ipc PROPERTIES
    VERSION ${PROJECT_VERSION}
    SOVERSION 0
)

install(TARGETS outpost_drive_dolphin_ipc
    LIBRARY DESTINATION "${OUTPOST_DRIVE_PRIVATE_LIBDIR}"
)

# 1. KDE Dolphin KOverlayIconPlugin (kf6/overlayicon)
kcoreaddons_add_plugin(outpostdriveoverlayplugin
    SOURCES
        src/overlay/outpost_overlay_plugin.cpp
        src/overlay/outpost_overlay_plugin_module.cpp
    INSTALL_NAMESPACE "kf6/overlayicon"
)
outpost_apply_strict_warnings(outpostdriveoverlayplugin)
target_include_directories(outpostdriveoverlayplugin PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src/overlay"
)
target_link_libraries(outpostdriveoverlayplugin PRIVATE
    outpost_drive_dolphin_ipc
    KF6::KIOCore
)
set_target_properties(outpostdriveoverlayplugin PROPERTIES
    INSTALL_RPATH "\$ORIGIN/${OUTPOST_OVERLAY_TO_PRIVATE_LIBDIR}"
)

# 2. KDE Dolphin KAbstractFileItemActionPlugin (kf6/kfileitemaction)
kcoreaddons_add_plugin(outpostdrivefileitemaction
    SOURCES
        src/action/outpost_file_item_action_plugin.cpp
        src/action/outpost_file_item_action_module.cpp
    INSTALL_NAMESPACE "kf6/kfileitemaction"
)
outpost_apply_strict_warnings(outpostdrivefileitemaction)
target_include_directories(outpostdrivefileitemaction PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src/action"
)
target_link_libraries(outpostdrivefileitemaction PRIVATE
    outpost_drive_dolphin_ipc
    KF6::CoreAddons
    KF6::KIOCore
    KF6::KIOWidgets
    Qt6::Widgets
)
set_target_properties(outpostdrivefileitemaction PROPERTIES
    INSTALL_RPATH "\$ORIGIN/${OUTPOST_ACTION_TO_PRIVATE_LIBDIR}"
)

if(BUILD_TESTING)
    add_executable(test_ipc_and_emblems
        tests/mock_ipc_server.cpp
        tests/test_ipc_and_emblems.cpp
    )
    outpost_apply_strict_warnings(test_ipc_and_emblems)
    target_link_libraries(test_ipc_and_emblems PRIVATE
        outpost_drive_dolphin_ipc
        Qt6::Test
        Qt6::Widgets
    )
    add_test(NAME test_ipc_and_emblems COMMAND test_ipc_and_emblems)

    add_executable(test_overlay_plugin
        src/overlay/outpost_overlay_plugin.cpp
        tests/mock_ipc_server.cpp
        tests/test_overlay_plugin.cpp
    )
    outpost_apply_strict_warnings(test_overlay_plugin)
    target_include_directories(test_overlay_plugin PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/src/overlay"
    )
    target_compile_definitions(test_overlay_plugin PRIVATE
        OUTPOST_OVERLAY_PLUGIN_PATH="$<TARGET_FILE:outpostdriveoverlayplugin>"
    )
    target_link_libraries(test_overlay_plugin PRIVATE
        outpost_drive_dolphin_ipc
        KF6::KIOCore
        Qt6::Test
        Qt6::Widgets
    )
    add_dependencies(test_overlay_plugin outpostdriveoverlayplugin)
    add_test(NAME test_overlay_plugin COMMAND test_overlay_plugin)

    add_executable(test_action_plugin
        src/action/outpost_file_item_action_plugin.cpp
        tests/mock_ipc_server.cpp
        tests/test_action_plugin.cpp
    )
    outpost_apply_strict_warnings(test_action_plugin)
    target_include_directories(test_action_plugin PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/src/action"
    )
    target_compile_definitions(test_action_plugin PRIVATE
        OUTPOST_ACTION_PLUGIN_PATH="$<TARGET_FILE:outpostdrivefileitemaction>"
        OUTPOST_PLUGIN_ROOT_DIR="${CMAKE_LIBRARY_OUTPUT_DIRECTORY}"
    )
    target_link_libraries(test_action_plugin PRIVATE
        outpost_drive_dolphin_ipc
        KF6::CoreAddons
        KF6::KIOCore
        KF6::KIOWidgets
        Qt6::Test
        Qt6::Widgets
    )
    add_dependencies(test_action_plugin outpostdrivefileitemaction)
    add_test(NAME test_action_plugin COMMAND test_action_plugin)
endif()
