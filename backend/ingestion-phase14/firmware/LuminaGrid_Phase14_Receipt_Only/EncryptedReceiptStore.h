#pragma once
#include <esp_flash_encrypt.h>
#include <esp_secure_boot.h>
#include <esp_partition.h>
#include <nvs.h>
#include <nvs_flash.h>
#include "ReceiptProbeCore.h"

class EncryptedReceiptStore : public lg8::BlobStore {
  static constexpr const char *dataPartition = "lg14_nvs";
  static constexpr const char *keyPartition = "lg14_keys";
  nvs_handle_t journalHandle = 0;
  bool ready = false;
  static const char *slotName(unsigned slot) { return slot ? "slot1" : "slot0"; }

  static bool matches(nvs_handle_t handle, const char *field, const char *expected) {
    char stored[65] = {};
    size_t length = sizeof(stored);
    const bool read = nvs_get_str(handle, field, stored, &length) == ESP_OK;
    return read && length == strlen(expected) + 1 && !memcmp(stored, expected, length);
  }

public:
  bool initialize() {
    // No provisioning, erasing, key generation or security setting changes.
    if (!esp_flash_encryption_enabled() || !esp_secure_boot_enabled()) return false;
    const auto *keys = esp_partition_find_first(ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_NVS_KEYS, keyPartition);
    const auto *data = esp_partition_find_first(ESP_PARTITION_TYPE_DATA,
      ESP_PARTITION_SUBTYPE_DATA_NVS, dataPartition);
    if (!keys || !data || !keys->encrypted || data->encrypted) return false;
    nvs_sec_cfg_t configuration{};
    if (nvs_flash_read_security_cfg(keys, &configuration) == ESP_OK)
      ready = nvs_flash_secure_init_partition(dataPartition, &configuration) == ESP_OK;
    lg14::wipe(&configuration, sizeof(configuration));
    return ready;
  }

  bool readKey(const lg14::Identity &identity, const char *scope, uint8_t key[32]) {
    lg14::wipe(key, 32);
    if (!ready || !identity.valid() || !lg7::hex(scope, 64)) return false;
    nvs_handle_t provider;
    if (nvs_open_from_partition(dataPartition, "lg14-device", NVS_READONLY, &provider) != ESP_OK) return false;
    size_t length = 32;
    const bool valid = matches(provider, "device", identity.deviceId) &&
      matches(provider, "keyid", identity.keyId) && matches(provider, "version", identity.version) &&
      matches(provider, "scope", scope) && matches(provider, "logical", "node001") &&
      matches(provider, "sid", "1") && matches(provider, "state", "active") &&
      nvs_get_blob(provider, "hmac", key, &length) == ESP_OK && length == 32 && lg14::validKey(key);
    nvs_close(provider);
    if (!valid) lg14::wipe(key, 32);
    return valid;
  }

  bool openJournal() {
    return ready && !journalHandle &&
      nvs_open_from_partition(dataPartition, "lg14-op", NVS_READWRITE, &journalHandle) == ESP_OK;
  }
  void closeJournal() {
    if (journalHandle) nvs_close(journalHandle);
    journalHandle = 0;
  }
  bool exists(unsigned slot) override {
    size_t length = 0;
    // Everything other than explicit absence is treated as occupied. A
    // failed read must never allow overwriting a possibly pending operation.
    return nvs_get_blob(journalHandle, slotName(slot), nullptr, &length) != ESP_ERR_NVS_NOT_FOUND;
  }
  bool read(unsigned slot, lg8::Operation &operation) override {
    size_t length = sizeof(operation);
    return nvs_get_blob(journalHandle, slotName(slot), &operation, &length) == ESP_OK &&
      length == sizeof(operation);
  }
  bool write(unsigned slot, const lg8::Operation &operation) override {
    return nvs_set_blob(journalHandle, slotName(slot), &operation, sizeof(operation)) == ESP_OK &&
      nvs_commit(journalHandle) == ESP_OK;
  }
};
