import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "@/app/manifest";
import { brand } from "@/lib/brand";
import { parseConfig } from "@/lib/config";
import { inviteEmail } from "@/lib/email/templates";

const PUBLIC_DIR = path.resolve(process.cwd(), "public");

function pngDimensions(file: string): { width: number; height: number } {
  const buf = readFileSync(file);
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe("branding local EQX", () => {
  it("usa nome, sigla e caminhos locais /brand/ por omissão", () => {
    expect(brand.name).toBe("EQX Folha de Serviço");
    expect(brand.shortName).toBe("EQX");
    expect(brand.logoUrl).toBe("/brand/eqx-logo.svg");
    expect(brand.faviconUrl).toBe("/brand/favicon_eqx.png");
    expect(brand.icon192Url).toBe("/brand/icon-192.png");
    expect(brand.icon512Url).toBe("/brand/icon-512.png");
    for (const value of [brand.logoUrl, brand.faviconUrl, brand.icon192Url, brand.icon512Url]) {
      expect(value.startsWith("/brand/")).toBe(true);
      expect(value).not.toMatch(/supabase|^https?:\/\//i);
    }
  });

  it("manifest tem tema/fundo EQX e ícones locais 192 e 512 sem URLs externas", () => {
    const m = manifest();
    expect(m.name).toBe("EQX Folha de Serviço");
    expect(m.short_name).toBe("EQX");
    expect(m.theme_color).toBe("#F1C411");
    expect(m.background_color).toBe("#F7F7F7");
    expect(m.start_url).toBe("/");
    expect(m.display).toBe("standalone");

    const icons = m.icons ?? [];
    expect(icons.map((i) => i.sizes).sort()).toEqual(["192x192", "192x192", "512x512", "512x512"]);
    expect(icons.map((i) => i.purpose).sort()).toEqual(["any", "any", "maskable", "maskable"]);
    for (const icon of icons) {
      expect(icon.src).toMatch(/^\/brand\/icon-(192|512)\.png$/);
      expect(icon.type).toBe("image/png");
    }
    expect(JSON.stringify(m).toLowerCase()).not.toContain("supabase");
    expect(JSON.stringify(m)).not.toMatch(/https?:\/\//);
  });

  it("assets locais existem com dimensões e formato corretos", () => {
    const logoFile = path.join(PUBLIC_DIR, "brand", "eqx-logo.svg");
    expect(existsSync(logoFile)).toBe(true);
    expect(statSync(logoFile).size).toBeGreaterThan(500_000);
    const svg = readFileSync(logoFile, "utf8");
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(svg).toMatch(/<svg[\s>]/);
    expect(svg).toContain("@keyframes");
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i);
    expect(svg.toLowerCase()).not.toContain("supabase");

    const faviconFile = path.join(PUBLIC_DIR, "brand", "favicon_eqx.png");
    expect(pngDimensions(faviconFile)).toEqual({ width: 334, height: 334 });
    expect(pngDimensions(path.join(PUBLIC_DIR, "brand", "icon-192.png"))).toEqual({ width: 192, height: 192 });
    expect(pngDimensions(path.join(PUBLIC_DIR, "brand", "icon-512.png"))).toEqual({ width: 512, height: 512 });
  });

  it("removeu os assets antigos de public/", () => {
    for (const oldAsset of [
      "ledger-logo.svg",
      "ledger-favicon.svg",
      "logo.png",
      "favicon.png",
      "favicon.svg",
      "icons/icon-192.svg",
      "icons/icon-512.svg",
    ]) {
      expect(existsSync(path.join(PUBLIC_DIR, oldAsset)), oldAsset).toBe(false);
    }
  });

  it("email por omissão usa o nome EQX e o logótipo local /brand/", () => {
    const config = parseConfig({
      DATA_BACKEND: "local",
      DATABASE_URL: "postgresql://ledger:pw@localhost:5432/ledger",
      AUTH_SECRET: "x".repeat(40),
      APP_URL: "https://eqx.example",
    });
    const mail = inviteEmail(config, {
      fullName: "Ana Teste",
      link: "https://eqx.example/auth/set-password?token=t",
    });
    expect(mail.subject).toContain("EQX Folha de Serviço");
    expect(mail.html).toContain("https://eqx.example/brand/eqx-logo.svg");
    expect(mail.html).toContain("EQX Folha de Serviço");
    expect(mail.html).not.toMatch(/supabase|ledger-logo|logo\.png|favicon\.png/i);
  });
});
