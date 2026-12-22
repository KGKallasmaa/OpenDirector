"""Create test objects as the current user even on an elevated Windows runner."""
import ctypes
from ctypes import wintypes
import sys

import pytest


def use_current_user_owner():
    api = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    api.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    prefix = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    api.GetTokenInformation.argtypes = [*prefix, ctypes.POINTER(wintypes.DWORD)]
    api.SetTokenInformation.argtypes = prefix
    token = wintypes.HANDLE()
    if not api.OpenProcessToken(kernel.GetCurrentProcess(), 0x0088, ctypes.byref(token)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        size = wintypes.DWORD()
        api.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))
        user = ctypes.create_string_buffer(size.value)
        if not api.GetTokenInformation(token, 1, user, len(user), ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        owner = ctypes.c_void_p.from_buffer(user)
        if not api.SetTokenInformation(token, 4, ctypes.byref(owner), ctypes.sizeof(owner)):
            raise ctypes.WinError(ctypes.get_last_error())
    finally:
        kernel.CloseHandle(token)


if __name__ == '__main__':
    use_current_user_owner()
    sys.exit(pytest.main(sys.argv[1:]))
