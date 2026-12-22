#pragma once
// Sequential UART and socket ownership reused from verified Phase5.
HardwareSerial modemSerial(2);
isolation::TcpDialEvidence dialEvidence;
isolation::TcpDialObserver dialObserver(dialEvidence);
// Passive Stream decorator. Only TinyGSM consumes this stream while it owns UART.
// Raw setup/DNS/cleanup use modemSerial sequentially, never concurrently.
class ObservedModemStream : public Stream {
public:
  ObservedModemStream(){setTimeout(100);} // Match the original HardwareSerial Stream timeout.
  int available() override {return modemSerial.available();}
  int read() override {
    int c=modemSerial.read();if(c>=0)dialObserver.rx((unsigned char)c);return c;
  }
  int peek() override {return modemSerial.peek();}
  void flush() override {modemSerial.flush();}
  size_t write(uint8_t c) override {
    size_t n=modemSerial.write(c);if(n)dialObserver.tx(c);return n;
  }
  size_t write(const uint8_t*bytes,size_t n) override {
    size_t sent=modemSerial.write(bytes,n);
    for(size_t i=0;i<sent;++i)dialObserver.tx(bytes[i]);return sent;
  }
} observedModemStream;
TinyGsm modem(observedModemStream);
// Keep each manual receive operation small and prohibit hidden reconnects.
class BoundedPlainClient : public TinyGsmClient {
  isolation::SingleDial singleDial;
public:
  explicit BoundedPlainClient(TinyGsm&m):TinyGsmClient(m,0){}
  int connect(const char*h,uint16_t p,int seconds) override {
    if(!singleDial.begin(h,p,seconds)) {
      dialEvidence.redialRejected=true;
      if(!dialEvidence.requested)dialEvidence.category="LOCAL GUARD REJECTION (no modem dial)";
      return 0;
    }
    dialObserver.begin(h);
    int result=TinyGsmClient::connect(h,p,seconds);
    dialObserver.end(result==1);
    // Require both ordered command acknowledgement and a matching socket outcome.
    return result==1&&dialEvidence.usable()?1:0;
  }
  bool rejectedReconnect() const {return singleDial.rejected;}
  int connect(const char*h,uint16_t p) override {return connect(h,p,75);}
  int connect(IPAddress ip,uint16_t p) override {return connect(ip.toString().c_str(),p,75);}
  void stop() override {TinyGsmClient::stop(1000);}
  void stop(uint32_t maxWaitMs) {TinyGsmClient::stop(maxWaitMs);}
  int read(uint8_t*buffer,size_t n) override {
    return TinyGsmClient::read(buffer,n>64?64:n);
  }
  int read() override {uint8_t c;return read(&c,1)==1?c:-1;}
} plain(modem);
ESP_SSLClient secure;
bssl::X509List anchors; // Program-lifetime owner; explicit append after startup records its result.

bool tlsEntropyEnabled=false;
class BoardRuntime : public isolation::Runtime {
public:
  uint32_t now() override {return millis();}
  void idle() override {delay(1);}
  void log(const std::string&s) override {Serial.println(s.c_str());}
  bool nonce(uint8_t*bytes,size_t size) override {
    if(!tlsEntropyEnabled||size!=isolation::NONCE_BYTES)return false;
    esp_fill_random(bytes,size);return true;
  }
  uint32_t freeHeap() override {return ESP.getFreeHeap();}
  uint32_t minHeap() override {return ESP.getMinFreeHeap();}
} runtime;
class ModemWire : public isolation::Wire {
public:
  int available() override {return modemSerial.available();}
  int read() override {return modemSerial.read();}
  void line(const std::string&s) override {modemSerial.print(s.c_str());modemSerial.write('\r');}
} wire;
class BoardSecurePath : public isolation::SecurePath {
  int error=0;
public:
  bool ready() override {
    return initializeTrust();
  }
  const char*configurationFailureReason() override {return "Approved CA/fingerprint or minimum heap unavailable; fail closed";}
  bool tcpConnect(const char*address,uint16_t port) override {
    if(!address||!isolation::publicOperatorIpv4(address)||port!=443) {
      dialEvidence.category="LOCAL GUARD REJECTION (no modem dial)";return false;
    }
    // An explicit timeout in seconds; SIM800 plain client always requests CIPSSL=0.
    // The core already confirmed that write/readback. No modem secure-client object.
    plain.setTimeout(50); // milliseconds; read chunks <=64 bound a stalled receive
    return plain.connect(address,port,75)==1;
  }
  bool tlsConnect(const char*host,uint16_t port,uint32_t utc) override {
    if((!endpoint.valid()||strcmp(host,endpoint.host))||port!=443){error=-10002;return false;}
    secure.setClient(&plain,true);
    // This isolated sketch uses no ADC, I2S, Bluetooth or Wi-Fi.
    useRealRandomGenerator(true);
    bootloader_random_enable();tlsEntropyEnabled=true;
    secure.setDebugLevel(0);
    secure.setTrustAnchors(&anchors);
    secure.setX509Time(utc);
    secure.setBufferSizes(16384,16384); // static arrays include full record overhead
    secure.setTimeout(15); // wrapper API uses SECONDS
    secure.setHandshakeTimeout(90); // wrapper API uses SECONDS
    if(!secure.setSSLVersion(BR_TLS12,BR_TLS12)) {error=-10001;return false;}
    // connect(host,443) stores the hostname and enters internal connectSSL(host,443).
    // With a live plain socket, it upgrades that socket without a second CIPSTART.
    // Do NOT call public connectSSL(host,port): 3.1.3 ignores its supplied arguments.
    bool ok=secure.connect(host,port)==1;
    // If the socket died before TLS setup, the engine pointer was never initialized.
    // Otherwise static context/buffers guarantee it remains alive, including OOM.
    error=plain.rejectedReconnect()?-2147483647:secure.getLastSSLError();
    return ok;
  }
  isolation::TcpDialEvidence tcpEvidence() const override {return dialEvidence;}
  int tlsError() override {return error;}
  size_t write(const uint8_t*p,size_t n) override {return secure.write(p,n);}
  void flush() override {secure.flush();}
  int available() override {return secure.available();}
  int read() override {return secure.read();}
  bool connected() override {return secure.connected();}
  void stop() override {
    secure.stop(); // bounded library close, then explicit bounded TinyGSM close
    plain.stop(1000);
    if(tlsEntropyEnabled){bootloader_random_disable();tlsEntropyEnabled=false;}
  }
} path;

