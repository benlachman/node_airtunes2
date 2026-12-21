#include <v8.h>
#include <node.h>


using namespace v8;
using namespace node;


namespace nodeairtunes {

void InitCodec(Local<Object>);

void Initialize(Local<Object> target) {

  Isolate* isolate = v8::Isolate::GetCurrent();
  HandleScope scope(isolate);

  InitCodec(target);
}

} // nodeairtunes namespace

NODE_MODULE(airtunes, nodeairtunes::Initialize);
