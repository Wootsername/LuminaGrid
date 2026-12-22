file(GLOB_RECURSE ssl_sources "vendor/ESP_SSLClient/src/*.c" "vendor/ESP_SSLClient/src/*.cpp")
idf_component_register(
    SRCS "firmware.cpp" "startup.cpp" "flash_guards.c" ${ssl_sources}
    INCLUDE_DIRS "." "vendor/TinyGSM/src" "vendor/ESP_SSLClient/src"
    REQUIRES espressif__arduino-esp32 mbedtls bootloader_support spi_flash esp_partition nvs_flash app_update)
target_compile_definitions(${COMPONENT_LIB} PRIVATE LG18_ENABLE_PHYSICAL_PROFILE=1)
set_source_files_properties(firmware.cpp PROPERTIES COMPILE_OPTIONS "-Wno-error=misleading-indentation")

set(guarded_calls
    nvs_flash_init nvs_flash_init_partition nvs_flash_init_partition_ptr
    nvs_flash_secure_init nvs_flash_secure_init_partition
    nvs_flash_erase nvs_flash_erase_partition nvs_flash_erase_partition_ptr nvs_commit
    esp_flash_write esp_flash_write_encrypted esp_flash_erase_chip esp_flash_erase_region
    esp_partition_write esp_partition_write_raw esp_partition_erase_range
    esp_ota_set_boot_partition esp_ota_mark_app_valid_cancel_rollback
    esp_ota_mark_app_invalid_rollback esp_ota_mark_app_invalid_rollback_and_reboot)
foreach(call IN LISTS guarded_calls)
    target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=${call}")
endforeach()
