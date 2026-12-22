file(GLOB_RECURSE ssl_sources "vendor/ESP_SSLClient/src/*.c" "vendor/ESP_SSLClient/src/*.cpp")
idf_component_register(SRCS "firmware.cpp" ${ssl_sources}
    INCLUDE_DIRS "." "vendor/TinyGSM/src" "vendor/ESP_SSLClient/src"
    REQUIRES mbedtls bootloader_support)
target_compile_definitions(${COMPONENT_LIB} PRIVATE LG18_ENABLE_PHYSICAL_PROFILE=1)
# Retain the original signed-wire headers under ESP-IDF strict warnings.
set_source_files_properties(firmware.cpp PROPERTIES COMPILE_OPTIONS "-Wno-error=misleading-indentation")
