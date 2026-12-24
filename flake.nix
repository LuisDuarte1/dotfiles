{
  description = "Dotfiles dependencies";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    hunk = {
      url = "github:modem-dev/hunk";
      inputs.nixpkgs.follows = "nixpkgs";
      # Nixpkgs 26.11 throws on x86_64-darwin, which bun2nix's default system list still names, and
      # evaluating hunk then fails; this flake only targets Linux.
      inputs.bun2nix.inputs.systems.url = "github:nix-systems/default-linux";
    };
    home-manager = {
      url = "github:nix-community/home-manager/7690127e7e1c90ab1dcaff525d0dafbeb7e14182";
      inputs.nixpkgs.follows = "hyprland/nixpkgs";
    };
    hyprland.url = "github:hyprwm/Hyprland/11cbc6c577b84ffb1edf4df3fc5b6128c3ae6947";
    hy3 = {
      url = "github:outfoxxed/hy3/4c0199b42967b3511e3520b75cfa1f6411fb7e87";
      inputs.hyprland.follows = "hyprland";
    };
    # Same nixpkgs as the GPU bridge's Mesa: Hex built on an older glibc than the driver finds no
    # Vulkan adapter, and its window needs Vulkan even when inference runs on the CPU.
    hex = {
      url = "github:anomalyco/hex/v3.8.1";
      inputs.nixpkgs.follows = "hyprland/nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
  };

  outputs = { self, nixpkgs, hunk, home-manager, hyprland, hy3, hex }:
    let
      system = "x86_64-linux";

      graphicalPkgs = hyprland.inputs.nixpkgs.legacyPackages.${system};
      hyprlandPackage = hyprland.packages.${system}.hyprland;
      hy3Package = hy3.packages.${system}.hy3;

      pkgs = nixpkgs.legacyPackages.${system};

      pi-coding-agent = pkgs.callPackage ./nix/pi.nix { };

      chrome-devtools-mcp = pkgs.callPackage ./nix/chrome-devtools-mcp.nix { };

      prometheus-mcp-server = pkgs.callPackage ./nix/prometheus-mcp-server.nix { };

      # Factory for npm-published pi extensions. Each per-extension nix file
      # is a thin wrapper that calls this factory with pname/hashes/lockfile.
      piExtension = pkgs.callPackage ./nix/pi-extension.nix { };

      pi-autoresearch = pkgs.callPackage ./nix/pi-autoresearch.nix { inherit piExtension; };
      plannotator = pkgs.callPackage ./nix/plannotator.nix { inherit piExtension; };
      pi-tldraw = pkgs.callPackage ./nix/pi-tldraw.nix { inherit piExtension; };
      sleep-guard = pkgs.callPackage ./nix/sleep-guard.nix { };
      pi-extensions = [ pi-autoresearch plannotator pi-tldraw sleep-guard ];

      # Patched pi plus the Nix-packaged extensions; sandboxes install this instead of the full workstation profile.
      pi-deps = pkgs.buildEnv {
        name = "pi-deps";
        paths = [ pi-coding-agent ] ++ pi-extensions;
        pathsToLink = [ "/bin" "/lib" ];
      };

      # Only the three daemons the systemd units run: the packages also ship helpers with
      # generic names (node_exporter's `tools`, `load-generator`) that would land on PATH.
      prometheus-local = pkgs.runCommand "prometheus-local" { } ''
        mkdir -p $out/bin
        ln -s ${pkgs.prometheus}/bin/prometheus $out/bin/
        ln -s ${pkgs.prometheus-node-exporter}/bin/node_exporter $out/bin/
        ln -s ${pkgs.prometheus-process-exporter}/bin/process-exporter $out/bin/
      '';
    in
    {
      homeConfigurations.lduarte = home-manager.lib.homeManagerConfiguration {
        pkgs = graphicalPkgs;
        extraSpecialArgs = {
          inherit hyprlandPackage hy3Package;
          xdphPackage = hyprland.packages.${system}.xdg-desktop-portal-hyprland;
          hyprlandRev = hyprland.rev;
          hy3Rev = hy3.rev;
        };
        modules = [
          ./home-manager/hyprland.nix
          hex.homeManagerModules.hex
        ];
      };

      # Expose `pi-coding-agent` as its own attribute so `pi-update` can build
      # it in isolation, without dragging in unrelated failures.
      packages.${system} = {
        inherit pi-coding-agent pi-autoresearch plannotator pi-tldraw sleep-guard pi-deps;

        default = pkgs.buildEnv {
          name = "dotfiles-deps";
          paths = with pkgs; [
            jq
            pspg
            util-linux
            go_1_26
            bun
            nodejs
            fd
            ripgrep
            glab
            git
            git-lfs
            kubernetes-helm
            pi-coding-agent
            chrome-devtools-mcp
            prometheus-mcp-server
            prometheus-local
            hunk.packages.${system}.default
          ] ++ pi-extensions;
        };
      };
    };
}
