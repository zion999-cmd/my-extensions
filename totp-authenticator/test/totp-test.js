const results = [];
const record = (group, name, ok, detail = "") => {
  results.push({ group, name, ok, detail });
};

async function expectCode(group, name, account, expected, timestamp) {
  try {
    const r = await TOTP.generate(account, timestamp ? { timestamp } : {});
    const ok = r.code === expected;
    record(group, name, ok, ok ? "" : `期望 ${expected}，实际 ${r.code}`);
  } catch (error) {
    record(group, name, false, String(error.message || error));
  }
}

async function expectThrow(group, name, fn, pattern) {
  try {
    await fn();
    record(group, name, false, "没有抛错");
  } catch (error) {
    const message = String(error.message || error);
    record(group, name, pattern.test(message), message);
  }
}

/* ---- RFC 6238 附录 B ---- */
const S1 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";                                        // 20 字节
const S256 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA";                   // 32 字节
const S512 =
  "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA"; // 64 字节

const TOTP_VECTORS = {
  "SHA-1": [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ],
  "SHA-256": [
    [59, "46119246"],
    [1111111109, "68084774"],
    [1111111111, "67062674"],
    [1234567890, "91819424"],
    [2000000000, "90698825"],
    [20000000000, "77737706"],
  ],
  "SHA-512": [
    [59, "90693936"],
    [1111111109, "25091201"],
    [1111111111, "99943326"],
    [1234567890, "93441116"],
    [2000000000, "38618901"],
    [20000000000, "47863826"],
  ],
};

const secretFor = (algorithm) =>
  algorithm === "SHA-256" ? S256 : algorithm === "SHA-512" ? S512 : S1;

async function runTotpVectors() {
  for (const [algorithm, vectors] of Object.entries(TOTP_VECTORS)) {
    for (const [timestamp, expected] of vectors) {
      await expectCode(
        "RFC 6238 · TOTP",
        `${algorithm} @ T=${timestamp}`,
        { secret: secretFor(algorithm), digits: 8, period: 30, algorithm, type: "totp" },
        expected,
        timestamp * 1000,
      );
    }
  }
}

/* ---- RFC 4226 附录 D ---- */
async function runHotpVectors() {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  for (let counter = 0; counter < expected.length; counter++) {
    await expectCode(
      "RFC 4226 · HOTP",
      `counter=${counter}`,
      { secret: S1, type: "hotp", counter, digits: 6 },
      expected[counter],
    );
  }
}

/* ---- 密钥处理 ---- */
async function runSecretCases() {
  const a = { secret: "jbswy3dpehpk3pxp", digits: 6, period: 30, algorithm: "SHA-1", type: "totp" };
  const b = { secret: "JBSW Y3DP EHPK 3PXP", digits: 6, period: 30, algorithm: "SHA-1", type: "totp" };
  const ra = await TOTP.generate(a, { timestamp: 1700000000000 });
  const rb = await TOTP.generate(b, { timestamp: 1700000000000 });
  record("密钥规范化", "小写 / 空格自动清理", ra.code === rb.code, `${ra.code} vs ${rb.code}`);

  const info = TOTP.inspectSecret("JBSWY3DPEHPK3PXP"); // 10 字节
  record("密钥规范化", "短密钥给出警告", info.valid && !!info.warning, info.warning);

  await expectThrow("密钥校验", "空密钥报错", () => TOTP.generate({ secret: "", digits: 6, period: 30 }), /密钥为空/);
  await expectThrow("密钥校验", "非法字符报错", () => TOTP.generate({ secret: "ABC1DEF", digits: 6, period: 30 }), /非法字符/);
  await expectThrow("密钥校验", "长度 1 mod 8 报错", () => TOTP.generate({ secret: "A", digits: 6, period: 30 }), /长度非法/);
        // 9 位 Base32 = 45 bit，可解出 5 字节，合法
        record("密钥校验", "长度 9 位（余 5 bit）报错", !TOTP.inspectSecret("AAAAAAAAA").valid);
  record("密钥校验", "长度 10 位可用", TOTP.inspectSecret("AAAAAAAAAA").valid);
  await expectThrow("参数校验", "位数越界报错", () => TOTP.generate({ secret: S1, digits: 5, period: 30 }), /位数/);
  await expectThrow("参数校验", "周期非法报错", () => TOTP.generate({ secret: S1, digits: 6, period: 0 }), /周期/);
  await expectThrow("参数校验", "算法不支持报错", () => TOTP.generate({ secret: S1, digits: 6, period: 30, algorithm: "MD5" }), /算法/);
}

/* ---- otpauth 解析 / 生成 ---- */
async function runOtpAuthCases() {
  const uri = "otpauth://totp/GitHub:me%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&digits=8&period=60&algorithm=SHA256";
  const parsed = TOTP.parseOtpAuth(uri);
  record("otpauth 解析", "issuer / label 分离", parsed.issuer === "GitHub" && parsed.label === "me@example.com", JSON.stringify({ issuer: parsed.issuer, label: parsed.label }));
  record("otpauth 解析", "digits / period / algorithm", parsed.digits === 8 && parsed.period === 60 && parsed.algorithm === "SHA-256", JSON.stringify(parsed));
  record("otpauth 解析", "非 otpauth 返回 null", TOTP.parseOtpAuth("https://example.com") === null);

  const hotpUri = "otpauth://hotp/ACME:alice?secret=JBSWY3DPEHPK3PXP&counter=7&issuer=ACME";
  const hotpParsed = TOTP.parseOtpAuth(hotpUri);
  record("otpauth 解析", "HOTP counter", hotpParsed.type === "hotp" && hotpParsed.counter === 7, JSON.stringify(hotpParsed));

  // label 里带冒号但没写 issuer 参数
  const onlyLabel = TOTP.parseOtpAuth("otpauth://totp/Big%20Corp%3Aroot?secret=JBSWY3DPEHPK3PXP");
  record("otpauth 解析", "label 带冒号时拆出 issuer", onlyLabel.issuer === "Big Corp" && onlyLabel.label === "root", JSON.stringify({ i: onlyLabel.issuer, l: onlyLabel.label }));

  // issuer 参数与 label 前缀冲突时，label 原样保留
  const mismatch = TOTP.parseOtpAuth("otpauth://totp/A%3Ab?secret=JBSWY3DPEHPK3PXP&issuer=X");
  record("otpauth 解析", "issuer 冲突时保留 label", mismatch.issuer === "X" && mismatch.label === "A:b", JSON.stringify({ i: mismatch.issuer, l: mismatch.label }));

  // 0/1/8/9 常被误当 Base32，必须报错而不是静默丢弃
  await expectThrow("otpauth 解析", "密钥含 0/1 时报错", () => TOTP.parseOtpAuth("otpauth://totp/x?secret=ABC0DEF1"), /非法字符/);

  const built = TOTP.buildOtpAuth({ issuer: "GitHub", label: "me@example.com", secret: "JBSWY3DPEHPK3PXP", digits: 6, period: 30, algorithm: "SHA-1", type: "totp" });
  const roundTrip = TOTP.parseOtpAuth(built);
  record("otpauth 生成", "默认参数不冗余", !built.includes("digits") && !built.includes("algorithm"), built);
  record("otpauth 生成", "往返一致", roundTrip.secret === "JBSWY3DPEHPK3PXP" && roundTrip.issuer === "GitHub" && roundTrip.label === "me@example.com", built);

  const builtHotp = TOTP.buildOtpAuth({ issuer: "ACME", label: "alice", secret: "JBSWY3DPEHPK3PXP", type: "hotp", digits: 6, counter: 3 });
  const backHotp = TOTP.parseOtpAuth(builtHotp);
  record("otpauth 生成", "HOTP 往返一致", backHotp.type === "hotp" && backHotp.counter === 3, builtHotp);

  const noIssuer = TOTP.parseOtpAuth("otpauth://totp/just-a-name?secret=JBSWY3DPEHPK3PXP");
  record("otpauth 解析", "无 issuer 时 label 完整保留", noIssuer.label === "just-a-name" && noIssuer.issuer === "", JSON.stringify({ i: noIssuer.issuer, l: noIssuer.label }));
}

/* ---- 时钟翻页行为 ---- */
async function runBoundaryCases() {
  const account = { secret: S1, digits: 6, period: 30, algorithm: "SHA-1", type: "totp" };
  const before = await TOTP.generate(account, { timestamp: 1799999999000 }); // ...59s
  const after = await TOTP.generate(account, { timestamp: 1800000000000 }); // 下一周期
  record("周期边界", "跨周期验证码变化", before.code !== after.code, `${before.code} → ${after.code}`);
  record("周期边界", "secondsLeft 归位", before.secondsLeft === 1 && after.secondsLeft === 30, `${before.secondsLeft} / ${after.secondsLeft}`);
  record("周期边界", "counter 递增", after.counter === before.counter + 1);
}

function render() {
  const failed = results.filter((r) => !r.ok);
  const summary = document.getElementById("summary");
  summary.textContent = failed.length
    ? `✗ ${failed.length} / ${results.length} 项失败`
    : `✓ ${results.length} / ${results.length} 项全部通过`;
  summary.className = failed.length ? "fail" : "pass";

  const groups = new Map();
  for (const r of results) {
    if (!groups.has(r.group)) groups.set(r.group, []);
    groups.get(r.group).push(r);
  }
  const out = document.getElementById("out");
  out.textContent = "";
  for (const [group, items] of groups) {
    const title = document.createElement("div");
    title.className = "group";
    title.textContent = group;
    out.appendChild(title);
    const table = document.createElement("table");
    table.innerHTML = "<thead><tr><th>用例</th><th>结果</th><th>说明</th></tr></thead>";
    const body = document.createElement("tbody");
    for (const item of items) {
      const tr = document.createElement("tr");
      const name = document.createElement("td");
      name.textContent = item.name;
      const res = document.createElement("td");
      res.className = `res ${item.ok ? "pass" : "fail"}`;
      res.textContent = item.ok ? "PASS" : "FAIL";
      const detail = document.createElement("td");
      const code = document.createElement("code");
      code.textContent = item.detail || "";
      detail.appendChild(code);
      tr.append(name, res, detail);
      body.appendChild(tr);
    }
    table.appendChild(body);
    out.appendChild(table);
  }

  window.__testSummary = {
    total: results.length,
    failed: failed.length,
    failures: failed.map((r) => `${r.group} / ${r.name}: ${r.detail}`),
  };
}

(async () => {
  await runTotpVectors();
  await runHotpVectors();
  await runSecretCases();
  await runOtpAuthCases();
  await runBoundaryCases();
  render();
})();
