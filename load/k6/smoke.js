import http from "k6/http";
import { check, sleep } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://localhost:3001";

export const options = {
  vus: 10,
  duration: "1m",
  thresholds: { http_req_failed: ["rate<0.01"] },
};

export default function () {
  const res = http.get(`${BASE_URL}/api/v1/health`);
  check(res, { "health 200": (r) => r.status === 200 });
  sleep(1);
}
