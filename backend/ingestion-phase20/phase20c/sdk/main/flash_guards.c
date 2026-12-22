#include "esp_flash.h"
#include "esp_ota_ops.h"
#include "esp_partition.h"
#include "nvs.h"
#include "nvs_flash.h"

// Deny mutations through the application-linked ESP-IDF APIs. These wrappers
// do not change the installed bootloader or any independent ROM operation.
#define DENY0(name)                        \
    extern __typeof__(name) __wrap_##name; \
    esp_err_t __wrap_##name(void) { return ESP_ERR_NOT_SUPPORTED; }

#define DENY1(name, type, arg)             \
    extern __typeof__(name) __wrap_##name; \
    esp_err_t __wrap_##name(type arg) { (void)arg; return ESP_ERR_NOT_SUPPORTED; }

DENY0(nvs_flash_init)
DENY0(nvs_flash_erase)
DENY1(nvs_flash_init_partition, const char *, label)
DENY1(nvs_flash_init_partition_ptr, const esp_partition_t *, partition)
DENY1(nvs_flash_erase_partition, const char *, label)
DENY1(nvs_flash_erase_partition_ptr, const esp_partition_t *, partition)
DENY1(nvs_flash_secure_init, nvs_sec_cfg_t *, config)
DENY1(nvs_commit, nvs_handle_t, handle)
DENY1(esp_flash_erase_chip, esp_flash_t *, chip)
DENY1(esp_ota_set_boot_partition, const esp_partition_t *, partition)
DENY0(esp_ota_mark_app_valid_cancel_rollback)
DENY0(esp_ota_mark_app_invalid_rollback)
DENY0(esp_ota_mark_app_invalid_rollback_and_reboot)

extern __typeof__(nvs_flash_secure_init_partition) __wrap_nvs_flash_secure_init_partition;
esp_err_t __wrap_nvs_flash_secure_init_partition(const char *label, nvs_sec_cfg_t *config) {
    (void)label;
    (void)config;
    return ESP_ERR_NOT_SUPPORTED;
}

extern __typeof__(esp_flash_write) __wrap_esp_flash_write;
esp_err_t __wrap_esp_flash_write(esp_flash_t *chip, const void *data, uint32_t at, uint32_t length) {
    (void)chip;
    (void)data;
    (void)at;
    (void)length;
    return ESP_ERR_NOT_SUPPORTED;
}

extern __typeof__(esp_flash_write_encrypted) __wrap_esp_flash_write_encrypted;
esp_err_t __wrap_esp_flash_write_encrypted(esp_flash_t *chip, uint32_t at, const void *data, uint32_t length) {
    (void)chip;
    (void)at;
    (void)data;
    (void)length;
    return ESP_ERR_NOT_SUPPORTED;
}

extern __typeof__(esp_flash_erase_region) __wrap_esp_flash_erase_region;
esp_err_t __wrap_esp_flash_erase_region(esp_flash_t *chip, uint32_t at, uint32_t length) {
    (void)chip;
    (void)at;
    (void)length;
    return ESP_ERR_NOT_SUPPORTED;
}

#define DENY_PARTITION_WRITE(name)                                                 \
    extern __typeof__(name) __wrap_##name;                                          \
    esp_err_t __wrap_##name(const esp_partition_t *partition, size_t at,             \
                           const void *data, size_t length) {                       \
        (void)partition; (void)at; (void)data; (void)length;                         \
        return ESP_ERR_NOT_SUPPORTED;                                              \
    }

DENY_PARTITION_WRITE(esp_partition_write)
DENY_PARTITION_WRITE(esp_partition_write_raw)

extern __typeof__(esp_partition_erase_range) __wrap_esp_partition_erase_range;
esp_err_t __wrap_esp_partition_erase_range(const esp_partition_t *partition, size_t at, size_t length) {
    (void)partition;
    (void)at;
    (void)length;
    return ESP_ERR_NOT_SUPPORTED;
}
