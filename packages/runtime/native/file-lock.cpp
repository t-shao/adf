#include <cerrno>
#include <fcntl.h>
#include <node_api.h>
#include <sys/file.h>

namespace {
bool descriptor(napi_env env, napi_callback_info info, int32_t* fd) {
    size_t count = 1;
    napi_value argument;
    if (napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr) != napi_ok ||
        count != 1 || napi_get_value_int32(env, argument, fd) != napi_ok) {
        napi_throw_error(env, nullptr, "Invalid lock descriptor");
        return false;
    }
    return true;
}

napi_value try_lock(napi_env env, napi_callback_info info) {
    int32_t fd;
    if (!descriptor(env, info, &fd)) {
        return nullptr;
    }
    const int flags = fcntl(fd, F_GETFD);
    if (flags == -1 || fcntl(fd, F_SETFD, flags | FD_CLOEXEC) == -1) {
        napi_throw_error(env, nullptr, "Cannot set FD_CLOEXEC");
        return nullptr;
    }
    int status;
    do {
        status = flock(fd, LOCK_EX | LOCK_NB);
    } while (status == -1 && errno == EINTR);
    if (status == -1 && errno != EWOULDBLOCK && errno != EAGAIN) {
        napi_throw_error(env, nullptr, "Cannot acquire file lock");
        return nullptr;
    }
    napi_value result;
    napi_get_boolean(env, status == 0, &result);
    return result;
}

napi_value unlock(napi_env env, napi_callback_info info) {
    int32_t fd;
    if (!descriptor(env, info, &fd)) {
        return nullptr;
    }
    int status;
    do {
        status = flock(fd, LOCK_UN);
    } while (status == -1 && errno == EINTR);
    if (status == -1) {
        napi_throw_error(env, nullptr, "Cannot release file lock");
        return nullptr;
    }
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

napi_value initialize(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"tryLock", nullptr, try_lock, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"unlock", nullptr, unlock, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    if (napi_define_properties(env, exports, 2, methods) != napi_ok) {
        return nullptr;
    }
    return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
