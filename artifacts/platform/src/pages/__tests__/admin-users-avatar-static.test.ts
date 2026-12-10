import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const page = readFileSync(resolve(process.cwd(), "src/pages/admin/users.tsx"), "utf8");

describe("admin users profile avatars", () => {
  it("renders each saved profile image with initials as an image-failure fallback", () => {
    expect(page).toContain('AvatarImage src={user.avatarUrl}');
    expect(page).toContain("AvatarFallback");
    expect(page).toContain("userInitials(user)");
    expect(page).toContain("data-testid={`user-avatar-${user.id}`}");
  });
});
