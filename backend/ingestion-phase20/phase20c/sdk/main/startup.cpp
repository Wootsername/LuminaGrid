#include <Arduino.h>
#include <HardwareSerial.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "sdkconfig.h"

#if defined(CONFIG_AUTOSTART_ARDUINO) || defined(CONFIG_ESP_PHY_CALIBRATION_AND_DATA_STORAGE) || \
    defined(CONFIG_ESP_WIFI_NVS_ENABLED)
#error "The Node 1 lab build requires the isolated startup path and no PHY/Wi-Fi NVS storage"
#endif

void setup();
void loop();

namespace {
constexpr size_t loopStackBytes = 8192;
constexpr BaseType_t loopCore = 1;

void receiptTask(void *) {
  Serial0.setPins(gpioNumberToDigitalPin(SOC_RX0), gpioNumberToDigitalPin(SOC_TX0));
  setup();
  for (;;) {
    loop();
  }
}
}  // namespace

extern "C" void app_main() {
  // ESP-IDF has initialized clocks, scheduling, GPIO and the console.
  // The original initArduino() path can erase NVS and confirm an OTA trial.
  if (xTaskCreatePinnedToCore(receiptTask, "receiptTask", loopStackBytes, nullptr, 1,
                              nullptr, loopCore) != pdPASS) {
    // A failed task allocation leaves the application idle without modem activity.
    return;
  }
}
