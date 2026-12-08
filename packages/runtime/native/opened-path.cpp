#include <fcntl.h>
#include <node_api.h>
#include <sys/param.h>

namespace {
napi_value opened_path(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value argument;
    int32_t fd;
    char path[MAXPATHLEN];
    if (napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr) != napi_ok ||
        count != 1 || napi_get_value_int32(env, argument, &fd) != napi_ok ||
        fcntl(fd, F_GETPATH, path) == -1) {
        napi_throw_error(env, nullptr, "Cannot resolve opened descriptor");
        return nullptr;
    }
    napi_value result;
    if (napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &result) != napi_ok) {
        return nullptr;
    }
    return result;
}

napi_value initialize(napi_env env, napi_value exports) {
    napi_value function;
    if (napi_create_function(env, "openedPath", NAPI_AUTO_LENGTH, opened_path, nullptr,
                             &function) != napi_ok ||
        napi_set_named_property(env, exports, "openedPath", function) != napi_ok) {
        return nullptr;
    }
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
