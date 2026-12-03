import os


def publish_new(temp_path, target):
    """Atomically publish a closed file from the same directory, without replacement."""
    if os.name == "nt":
        # Windows rename fails if the target exists.
        os.rename(temp_path, target)
    else:
        os.link(temp_path, target)
