# Roadmap

The first rule for everything here: **never destroy a file of the user.** The order is the intended one, not a promise.

1. **Map the problems.** Done on Windows: about 285 scenarios and large repositories. What lost a file was fixed, and what Git gives no way to avoid is in the [known limitations](limitations.md).
2. **An issue for each known problem**, with a priority. Done: see the [issues](https://github.com/rabrunos/GitLayer/issues). The ones that can lose a file come first.
3. **Install with `winget install gitlayer`.** GitLayer is one program that needs nothing else installed, and its releases are ready to download. What is left is to publish it in the Windows package manager.
4. **The color of each layer in VS Code**, as the browser script already does on GitHub.
5. **Layer files in searches.** Find a general way for search tools not to skip them.
6. **Linux and macOS.**
