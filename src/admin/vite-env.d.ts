declare namespace AdminBuild {
  const backendUrl: string | undefined;
  const authType: string | undefined;
  const jwtTokenStorageKey: string | undefined;
}

import __BACKEND_URL__ = AdminBuild.backendUrl;
import __AUTH_TYPE__ = AdminBuild.authType;
import __JWT_TOKEN_STORAGE_KEY__ = AdminBuild.jwtTokenStorageKey;
