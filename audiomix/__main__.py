import sys


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] in ("mix", "render", "list-formats", "-h", "--help"):
        from .cli import main as cli_main
        return cli_main(args)
    from .server import serve
    port = 0
    if "--port" in args:
        port = int(args[args.index("--port") + 1])
    return serve(port=port, open_browser="--no-browser" not in args,
                 window="--browser" not in args)


if __name__ == "__main__":
    sys.exit(main())
