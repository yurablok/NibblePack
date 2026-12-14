# PostgreSQL extension: NibblePack decoder.
#
# Override the PostgreSQL installation root with -DPostgreSQL_ROOT=<path>.

set(NIBBLEPACK_EXT_VERSION "0.1")

set(PostgreSQL_ROOT "" CACHE PATH "PostgreSQL installation root")

find_program(NIBBLEPACK_PG_CONFIG NAMES pg_config
    HINTS "${PostgreSQL_ROOT}/bin" "$ENV{ProgramFiles}/PostgreSQL/bin"
          "$ENV{ProgramW6432}/PostgreSQL/bin" "/usr/bin" "/usr/local/bin"
)
if(NOT NIBBLEPACK_PG_CONFIG)
    message(WARNING "PostgreSQL pg_config not found - skipping the pg_nibblepack extension")
    return()
endif()

function(pg_config_var flag out)
    execute_process(COMMAND "${NIBBLEPACK_PG_CONFIG}" "${flag}"
        OUTPUT_VARIABLE ov OUTPUT_STRIP_TRAILING_WHITESPACE
        ERROR_QUIET RESULT_VARIABLE rv
    )
    if(NOT rv EQUAL 0)
        set(${out} "" PARENT_SCOPE)
    else()
        set(${out} "${ov}" PARENT_SCOPE)
    endif()
endfunction()

pg_config_var("--version" PG_VERSION)
pg_config_var("--includedir" PG_INCLUDEDIR)
pg_config_var("--includedir-server" PG_INCLUDE_SERVER)
pg_config_var("--libdir" PG_LIBDIR)
pg_config_var("--sharedir" PG_SHAREDIR)
pg_config_var("--bindir" PG_BINDIR)
if(NOT PG_INCLUDE_SERVER OR NOT EXISTS "${PG_INCLUDE_SERVER}/postgres.h")
    message(WARNING "PostgreSQL server headers not found - skipping the pg_nibblepack extension")
    return()
endif()

set(_backend_arch "")
if(EXISTS "${PG_BINDIR}/postgres.exe") # Windows: PE
    check_file_arch("${PG_BINDIR}/postgres.exe" _backend_arch)
elseif(EXISTS "${PG_BINDIR}/postgres") # Unix: ELF / Mach-O
    check_file_arch("${PG_BINDIR}/postgres" _backend_arch)
endif()

set(NIBBLEPACK_ARCH_MATCH YES)
set(NIBBLEPACK_ARCH_NOTE "")
if(_backend_arch STREQUAL "")
    set(NIBBLEPACK_ARCH_MATCH NO)
    set(NIBBLEPACK_ARCH_NOTE "could not detect the backend architecture")
elseif(NOT _backend_arch STREQUAL "${BUILD_ARCH}")
    set(NIBBLEPACK_ARCH_MATCH NO)
    set(NIBBLEPACK_ARCH_NOTE "the backend is ${_backend_arch}, the build is ${BUILD_ARCH}")
endif()

# --- the module ---------------------------------------------------------------

# On Unix the module links with backend symbols unresolved (they are resolved
# by postgres at load time), so it builds for any backend architecture. On
# Windows the import library pins the architecture: on a mismatch the target
# is excluded from the default build (it cannot link), and the install step
# is skipped.
set(_nibblepack_all "")
if(WIN32 AND NOT NIBBLEPACK_ARCH_MATCH)
    set(_nibblepack_all EXCLUDE_FROM_ALL)
    message(STATUS "nibblepack: excluded from the default build - ${NIBBLEPACK_ARCH_NOTE} "
                   "(postgres.lib cannot be linked across architectures)")
endif()

add_library(pgNibblePack MODULE ${_nibblepack_all}
    "nibblepack.c"
    "niblp_c.cpp"
    "../../cpp/NibblePack.cpp"
)

set_target_properties(pgNibblePack PROPERTIES
    OUTPUT_NAME "pg_nibblepack"
    PREFIX "" # no lib prefix: CREATE EXTENSION loads $libdir/pg_nibblepack
    C_STANDARD 11
    C_STANDARD_REQUIRED ON
    # gnu11: glibc 2.19 hides sigjmp_buf under __USE_POSIX,
    # which strict ANSI (-std=c11) does not enable
    C_EXTENSIONS ON
    CXX_STANDARD 17
    CXX_STANDARD_REQUIRED OFF
)

if(MSVC)
    set_target_properties(pgNibblePack PROPERTIES
        MSVC_RUNTIME_LIBRARY "MultiThreaded" # self-contained: /MT
    )
    target_compile_options(pgNibblePack PRIVATE
        /permissive-
        /utf-8
    )
    # Warnings from PostgreSQL's own headers
    set_source_files_properties("nibblepack.c" PROPERTIES
        COMPILE_OPTIONS "/wd4244;/wd4267")
else()
    # The project compiles everything with -fvisibility=hidden, but the
    # 9.4 backend headers export the PG symbols by default visibility
    # (their PGDLLEXPORT is empty): re-enable the default visibility.
    target_compile_options(pgNibblePack PRIVATE
        -fvisibility=default
    )
endif()

target_include_directories(pgNibblePack PRIVATE
    "${PG_INCLUDE_SERVER}"
    "../../cpp"
    "../../deps/string-view-lite/include/nonstd"
)
if(WIN32)
    target_include_directories(pgNibblePack PRIVATE
        "${PG_INCLUDE_SERVER}/port/win32")
    if(EXISTS "${PG_INCLUDE_SERVER}/port/win32_msvc")
        target_include_directories(pgNibblePack PRIVATE
            "${PG_INCLUDE_SERVER}/port/win32_msvc")
    endif()
    # if(NOT EXISTS "${PG_LIBDIR}/postgres.lib")
    #     message(STATUS "postgres.lib not found in ${PG_LIBDIR} - the link step will fail")
    # endif()
    target_link_libraries(pgNibblePack PRIVATE "${PG_LIBDIR}/postgres.lib")
endif()

# pg_config --version  =>  "PostgreSQL 19.0"  =>  "19.0"
string(REGEX MATCH "[0-9]+(\\.[0-9]+)?" PG_VERSION_SHORT "${PG_VERSION}")
add_metainfo(pgNibblePack
    VERSION ${NIBBLEPACK_EXT_VERSION}
    DESCRIPTION "NibblePack for PostgreSQL ${PG_VERSION_SHORT}"
    COPYRIGHT "Apache-2.0 license"
)

message(STATUS "NibblePack PostgreSQL extension: ${PG_VERSION} (${PG_BINDIR})")

# --- the install SQL and the control ------------------------------------------

# PARALLEL SAFE in CREATE FUNCTION exists since 9.6.
#   "9.4" =>  90400 (PG_VERSION_NUM style)
#  "19.0" => 190000
string(REGEX MATCH "^([0-9]+)\\.?([0-9]+)?" _pg_ver "${PG_VERSION_SHORT}")
set(_pg_major "${CMAKE_MATCH_1}")
set(_pg_minor "${CMAKE_MATCH_2}")
if("${_pg_minor}" STREQUAL "")
    set(_pg_minor "0")
endif()
math(EXPR PG_VERSION_NUM "${_pg_major} * 10000 + ${_pg_minor} * 100")
if(PG_VERSION_NUM GREATER_EQUAL 90600)
    set(PARALLEL " PARALLEL SAFE")
else()
    set(PARALLEL "")
endif()
set(_pg_flavor "pg${PG_VERSION_SHORT}")

if("${BUILD_DIRECTORY}" STREQUAL "")
    message(FATAL_ERROR "BUILD_DIRECTORY is not set: init_project must run before project()")
endif()

configure_file(pg_nibblepack.sql
    "${BUILD_DIRECTORY}/pg_nibblepack--${NIBBLEPACK_EXT_VERSION}-${_pg_flavor}.sql"
    @ONLY)
configure_file(pg_nibblepack.control
    "${BUILD_DIRECTORY}/pg_nibblepack.control"
    @ONLY)

# Re-run the configure when the sources change.
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/pg_nibblepack.sql"
    "${CMAKE_CURRENT_SOURCE_DIR}/pg_nibblepack.control")

# --- optional installation into the PostgreSQL installation -------------------

if(NIBBLEPACK_ARCH_MATCH)
    install(TARGETS pgNibblePack
        RUNTIME DESTINATION "${PG_LIBDIR}"
        LIBRARY DESTINATION "${PG_LIBDIR}"
    )
    install(FILES
        "${BUILD_DIRECTORY}/pg_nibblepack.control"
        "${BUILD_DIRECTORY}/pg_nibblepack--${NIBBLEPACK_EXT_VERSION}-${_pg_flavor}.sql"
        DESTINATION "${PG_SHAREDIR}/extension")
else()
    message(STATUS "nibblepack: the install step is skipped - ${NIBBLEPACK_ARCH_NOTE}")
endif()
