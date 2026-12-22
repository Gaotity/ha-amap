{
  description = "HA AMap development shell and offline metadata checks";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f {
            inherit system;
            pkgs = import nixpkgs { inherit system; };
          }
        );
    in
    {
      devShells = forAllSystems (
        { pkgs, ... }:
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.pnpm
              pkgs.jq
              pkgs.python3
              pkgs.zip
              pkgs.unzip
            ];
          };
        }
      );

      checks = forAllSystems (
        { pkgs, ... }:
        let
          metadataFiles = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./hacs.json
              ./package.json
              ./tsconfig.json
              ./custom_components/ha_amap/manifest.json
            ];
          };
        in
        {
          metadata = pkgs.runCommand "ha-amap-metadata-check"
            {
              nativeBuildInputs = [ pkgs.jq ];
            }
            ''
              set -euo pipefail

              jq -e '
                .name == "HA AMap"
                and .zip_release == true
                and .filename == "ha_amap.zip"
                and .hide_default_branch == true
                and .country == ["CN"]
                and .homeassistant == "2024.7.0"
                and (has("render_readme") | not)
                and (has("content_in_root") | not)
              ' ${metadataFiles}/hacs.json >/dev/null

              jq -e '
                .name == "ha-amap"
                and (.scripts | has("dev") and has("build") and has("package:integration") and has("lint") and has("typecheck") and has("test:unit") and has("test:e2e") and has("test"))
                and (.dependencies | has("lit") and has("@mdi/js") and has("es-toolkit") and has("nanostores") and has("@nanostores/lit") and has("ofetch"))
                and (.devDependencies | has("oxlint") and has("typescript") and has("vite") and has("vitest") and has("happy-dom") and has("@playwright/test"))
              ' ${metadataFiles}/package.json >/dev/null

              pkg_version=$(jq -r '.version' ${metadataFiles}/package.json)
              jq -e --arg v "$pkg_version" '
                .domain == "ha_amap"
                and .name == "HA AMap"
                and .config_flow == true
                and .single_config_entry == true
                and .version == $v
              ' ${metadataFiles}/custom_components/ha_amap/manifest.json >/dev/null

              jq -e '
                .compilerOptions.strict == true
                and .compilerOptions.noUncheckedIndexedAccess == true
                and .compilerOptions.target == "ES2022"
                and .compilerOptions.module == "ESNext"
                and .compilerOptions.moduleResolution == "bundler"
                and .compilerOptions.experimentalDecorators == true
                and .compilerOptions.useDefineForClassFields == false
                and .compilerOptions.skipLibCheck == true
              ' ${metadataFiles}/tsconfig.json >/dev/null

              touch "$out"
            '';
        }
      );
    };
}
