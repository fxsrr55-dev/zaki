function wallpaperSlot(ctx, ui, getImage) {
    ctx.AddSlot({
        id: "wallpaper",
        at: "window.overlay",
        render: (view, props) => {
            const image = getImage();
            if (!image) return ui.box({ w: 0, h: 0 }, []);
            return ui.image({
                key: "infinite-wallpaper",
                src: image.src, w: props.width || "full", h: props.height || "full",
                fit: image.fit || "cover", opacity: image.opacity, preview: false,
            });
        },
    });
}
module.exports = { wallpaperSlot };
