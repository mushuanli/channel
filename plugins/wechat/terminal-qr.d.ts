declare module 'qrcode-terminal' {
    const terminal: {generate(url: string, options: {small: boolean}): void};
    export default terminal;
}
